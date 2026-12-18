/**
 * 视频迁移：候选查询与目标路径推导（纯读，不写盘）
 *
 * 候选口径（唯一一条）：`source='icloud' AND type='video' AND file_size>0`。
 *   - 不碰实况：实况照片在库里是「图片资产 + live_video 字段」，MOV 不单独成行，天然排除；
 *   - 不碰 import：用户自己的导入件不参与，避免「迁入再迁出」；
 *   - 没有 `taken_at_local` 的排除：delete-list 的三键里 DATE 只能来自它，缺了必然匹配失败，
 *     与其让用户选完再报「云端未找到」，不如一开始就说清楚有几条不进来。
 */
import path from 'node:path'
import { getDb } from '../db/index.js'
import { getCurrentLibrary } from '../context.js'
import { libraryImportDir } from '../db/libraries.js'
import { dateToDir } from '../import/conflict.js'
import { sanitizeFileSegment } from '../utils/filename.js'
import { getLedgerSnapshot, type LedgerSnapshot } from './store.js'
import { moveManifestEntry } from '../scanner/manifest.js'
import { bumpDataVersion } from '../db/dataVersion.js'
import type { CandidatePage, MigrateCandidate, MigrateProgress } from './types.js'

/** 单批硬上限（用户定：100） */
export const MAX_BATCH = 100

/** 最小容量选项（MB）；0 = 全部 */
export const MIN_SIZE_OPTIONS = [0, 50, 100, 200] as const

interface AssetRow {
  id: number
  filename: string
  file_path: string
  file_size: number
  taken_at_local: string
  file_mtime: number | null
  duration: number | null
  width: number | null
  height: number | null
}

/** 相对库根的正斜杠路径（API 与前端统一用它，避免反斜杠在 JSON 里被转义成 \\\\） */
export function toPosix(relPath: string): string {
  return relPath.replace(/\\/g, '/')
}

/** 预估落点（相对库根的绝对路径）：import/YYYY/MM/DD/<filename> */
export function targetPathFor(libRoot: string, dateTaken: string, filename: string): string {
  const safe = sanitizeFileSegment(filename)
  return path.join(libraryImportDir(libRoot), dateToDir(dateTaken), safe)
}

/** iCloud 视频总量（进度分母） */
export function icloudVideoTotals(): { count: number; bytes: number } {
  const row = getDb()
    .prepare(
      `SELECT COUNT(*) AS n, COALESCE(SUM(file_size), 0) AS b
       FROM assets
       WHERE source = 'icloud' AND type = 'video' AND file_size > 0`,
    )
    .get() as { n: number; b: number }
  return { count: row.n, bytes: row.b }
}

export function buildProgress(ledger: LedgerSnapshot = getLedgerSnapshot()): MigrateProgress {
  const totals = icloudVideoTotals()
  return {
    movedCount: ledger.summary.movedCount,
    movedBytes: ledger.summary.movedBytes,
    totalCount: totals.count,
    totalBytes: totals.bytes,
  }
}

/**
 * 候选分页。
 *
 * 排序固定为「容量降序 + id 降序」且**不可改**：这个功能的唯一目的是腾空间，
 * 允许按时间排会让用户挑走一堆小文件、空间却没变，白白消耗一次删除额度。
 */
export function listCandidates(opts: { minSize?: number; limit?: number }): CandidatePage {
  const lib = getCurrentLibrary()
  if (!lib) {
    return {
      total: 0,
      totalBytes: 0,
      pageBytes: 0,
      skippedNoDate: 0,
      items: [],
      progress: { movedCount: 0, movedBytes: 0, totalCount: 0, totalBytes: 0 },
    }
  }
  const db = getDb()
  const minSize = Math.max(0, Math.trunc(opts.minSize ?? 0))
  const limit = Math.min(MAX_BATCH, Math.max(1, Math.trunc(opts.limit ?? MAX_BATCH)))

  const where = `source = 'icloud' AND type = 'video' AND file_size > 0
                 AND taken_at_local IS NOT NULL AND taken_at_local <> '' AND file_size >= ?`

  const totalRow = db
    .prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(file_size), 0) AS b FROM assets WHERE ${where}`)
    .get(minSize) as { n: number; b: number }

  const rows = db
    .prepare(
      `SELECT id, filename, file_path, file_size, taken_at_local, file_mtime, duration, width, height
       FROM assets WHERE ${where}
       ORDER BY file_size DESC, id DESC
       LIMIT ?`,
    )
    .all(minSize, limit) as AssetRow[]

  const skippedNoDate = (
    db
      .prepare(
        `SELECT COUNT(*) AS n FROM assets
         WHERE source = 'icloud' AND type = 'video' AND file_size > 0
           AND (taken_at_local IS NULL OR taken_at_local = '')`,
      )
      .get() as { n: number }
  ).n

  // 整次候选查询共用一份台账快照：已迁移 id 与待补搬集合不再各解析一遍 JSON
  const ledger = getLedgerSnapshot()
  const movedIds = ledger.movedIds
  // 待补搬的条目看起来就是普通候选（source 仍是 icloud，文件还在原处），
  // 但它已经**没有云端原片**可删了。打上标记后前端才能说清楚「这条只要搬，不会再动云端」，
  // 否则用户会以为还要再删一次、或者预检报「云端未找到」时以为出了错。
  const fixups = ledger.fixups
  const items: MigrateCandidate[] = rows.map((r) => ({
    id: r.id,
    filename: r.filename,
    filePath: toPosix(r.file_path),
    size: r.file_size,
    dateTaken: r.taken_at_local,
    duration: r.duration,
    width: r.width,
    height: r.height,
    targetPath: toPosix(
      toRel(lib.library_root, targetPathFor(lib.library_root, r.taken_at_local, r.filename)),
    ),
    migratedBefore: movedIds.has(r.id),
    ...(fixups.has(r.id) ? { fixup: true } : {}),
  }))

  return {
    total: totalRow.n,
    totalBytes: totalRow.b,
    pageBytes: items.reduce((sum, i) => sum + i.size, 0),
    skippedNoDate,
    items,
    progress: buildProgress(ledger),
  }
}

/** 绝对路径 → 相对库根（统一正斜杠），只用于展示 */
function toRel(root: string, abs: string): string {
  return path.relative(root, abs)
}

export interface AssetForMigrate extends AssetRow {
  /** 绝对源路径 */
  absPath: string
  /** 绝对目标路径 */
  absTarget: string
  /** 相对库根的落点（写回 DB 用，保持与扫描器一致的反斜杠） */
  relTarget: string
}

/**
 * 按 id 取资产行并补齐源/目标绝对路径。
 *
 * 只返回仍然满足候选口径的行：预检与执行之间用户可能删过文件、跑过扫描，
 * 这里的二次过滤与 `applyCleanup` 的复核是同一个思路 —— 不信任任何前端传来的 id。
 */
export function loadAssetsForMigrate(ids: number[]): { found: AssetForMigrate[]; missing: number[] } {
  const lib = getCurrentLibrary()
  if (!lib) return { found: [], missing: ids }
  const db = getDb()
  const stmt = db.prepare(
    `SELECT id, filename, file_path, file_size, taken_at_local, file_mtime, duration, width, height
     FROM assets
     WHERE id = ? AND source = 'icloud' AND type = 'video'`,
  )
  const found: AssetForMigrate[] = []
  const missing: number[] = []
  for (const id of ids) {
    const row = stmt.get(id) as AssetRow | undefined
    if (!row || !row.taken_at_local) {
      missing.push(id)
      continue
    }
    const absTarget = targetPathFor(lib.library_root, row.taken_at_local, row.filename)
    found.push({
      ...row,
      absPath: path.join(lib.library_root, row.file_path),
      absTarget,
      relTarget: path.relative(lib.library_root, absTarget),
    })
  }
  return { found, missing }
}

/** 把资产行写回为 import 来源（保留 id：缩略图 / FTS / 忽略状态全部沿用） */
export function markAsImported(id: number, relTarget: string): void {
  const db = getDb()
  const tx = db.transaction(() => {
    const old = db.prepare(`SELECT file_path FROM assets WHERE id = ?`).get(id) as
      { file_path: string } | undefined
    db.prepare(`UPDATE assets SET file_path = ?, source = 'import' WHERE id = ?`).run(relTarget, id)
    // 文件已 rename 到新路径：清单键同步迁移，否则下一次自动扫描会把这次迁移误判为文件变化
    if (old) moveManifestEntry(db, old.file_path, relTarget)
    bumpDataVersion(db)
  })
  tx()
}
