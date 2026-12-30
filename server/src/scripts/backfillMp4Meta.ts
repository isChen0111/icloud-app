/**
 * 一次性维护：用独立 MP4 解析模块回填真实库里的视频元数据
 *
 * 用途（针对旧版 mp4Probe 漏掉的字段）：
 *   1. 补齐实况视频侧缺失的 `live_video_cid`（只补空值，不覆盖已有值；冲突直接中止）
 *   2. 按统一日期规则更新普通视频日期，并把实况主图从文件时间兜底提升为 `live-pair-video`
 *   3. 对 `colorUncertain`（10-bit 无 colr）视频删旧封面、置回 pending 并用 ffprobe 色彩链重建 grid 封面
 *
 * 用法（在 server 目录，先停掉后端调试进程）：
 *   npm run backfill:mp4-meta                              # 默认 dry-run，只读不写
 *   npm run backfill:mp4-meta -- --apply                   # 备份两个 DB → 写库 → 重建受影响的封面
 *   npm run backfill:mp4-meta -- --apply --library 1       # 只处理指定库（可逗号分隔多个 id）
 *
 * 安全性：
 *   - 默认 dry-run，不写库、不删缓存；
 *   - `--apply` 先对 meta.db 和每个目标 library.db 做 SQLite 在线备份，并单独备份将被替换的封面文件；
 *   - 计划阶段发现解析失败、L1 校验不通过或 UUID 冲突时整体中止，绝不带病写入；
 *   - 脚本可重复执行：已填的 UUID 跳过，已更新的日期不再计划更新，封面已可用则直接命中。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type Database from 'better-sqlite3'
import { config } from '../config.js'
import { bumpDataVersion } from '../db/dataVersion.js'
import { closeDb } from '../db/index.js'
import { closeMetaDb, getMetaDb, listLibraries, type LibraryRow } from '../db/libraries.js'
import { dbFor } from '../core/runtime-pool.js'
import { libraryPathsOf, runWithLibrary, type LibraryPaths } from '../core/libraryRuntime.js'
import { ensureThumbnail, isCacheUsable, thumbCachePath } from '../pipeline/thumbnails.js'
import { probeMp4, validateMp4Probe, type Mp4Probe, type Mp4VideoMeta } from '../metadata/mp4/index.js'
import {
  mergeDateResolution,
  resolutionToColumns,
  resolveMediaDate,
  type DateConfidence,
  type DatePrecision,
  type DateResolution,
  type DateSource,
  type TzSource,
} from '../metadata/dateResolver.js'
import { toDateCompact } from '../utils/date.js'
import { createLogger } from '../core/logger.js'

const log = createLogger('backfill-mp4-meta')

/** 与 dateResolver 中「文件时间/目录兜底」同口径；实况只有落到这些来源时才用配对视频回填 */
const FALLBACK_DATE_SOURCES = new Set([
  'mtime',
  'mtime-upload-fallback',
  'icloudpd-asset-date',
  'directory-mtime',
])

/** app_meta 键：记录 colorUncertain 视频封面已经按新色彩链重建过，避免重复执行时无故重做 */
const COVERS_DONE_KEY = 'mp4_backfill_hdr_covers_done'

export interface BackfillAssetRow {
  id: number
  type: string
  filename: string
  file_path: string
  live_video: string | null
  content_identifier: string | null
  live_video_cid: string | null
  file_mtime: number | null
  taken_at_utc: string
  taken_at_local: string
  tz_offset_minutes: number
  tz_source: string
  date_source: string
  date_confidence: string
  date_precision: string
  date_raw: string | null
}

export type DateColumns = ReturnType<typeof resolutionToColumns>

export interface AssetBackfillPlan {
  row: BackfillAssetRow
  videoRelPath: string | null
  cidUpdate: { column: 'live_video_cid' | 'content_identifier'; value: string } | null
  dateUpdate: { columns: DateColumns; localChanged: boolean } | null
  colorUncertain: boolean
  problems: string[]
}

function existingResolution(row: BackfillAssetRow): DateResolution {
  return {
    takenAtUtc: row.taken_at_utc,
    takenAtLocal: row.taken_at_local,
    tzOffsetMinutes: row.tz_offset_minutes,
    tzSource: row.tz_source as TzSource,
    dateSource: row.date_source as DateSource,
    dateConfidence: row.date_confidence as DateConfidence,
    datePrecision: row.date_precision as DatePrecision,
    dateRaw: row.date_raw,
    canPatchExif: false,
  }
}

function dateColumnsChanged(cols: DateColumns, row: BackfillAssetRow): boolean {
  return (
    cols.taken_at_utc !== row.taken_at_utc ||
    cols.taken_at_local !== row.taken_at_local ||
    cols.tz_offset_minutes !== row.tz_offset_minutes ||
    cols.tz_source !== row.tz_source ||
    cols.date_source !== row.date_source ||
    cols.date_confidence !== row.date_confidence ||
    cols.date_precision !== row.date_precision ||
    (cols.date_raw ?? null) !== (row.date_raw ?? null)
  )
}

function planDateUpdate(
  row: BackfillAssetRow,
  vm: Mp4VideoMeta,
): { columns: DateColumns; localChanged: boolean } | null {
  const isLive = row.type === 'live'
  let fresh: DateResolution | null = null
  if (!isLive) {
    fresh = resolveMediaDate({
      kind: 'video',
      videoMeta: vm,
      relPath: row.file_path,
      mtimeMs: row.file_mtime,
    })
  } else if (FALLBACK_DATE_SOURCES.has(row.date_source)) {
    // 与 scanner/ingest 的实况回填同一路径：主图无 EXIF 日期落到文件时间兜底时，
    // 用配对视频的 Apple/容器拍摄时间生成 live-pair-video。
    fresh = resolveMediaDate({
      kind: 'image',
      imageMeta: null,
      pairedVideoMeta: vm,
      relPath: row.file_path,
      mtimeMs: row.file_mtime,
    })
    if (fresh && fresh.dateSource !== 'live-pair-video') fresh = null
  }
  if (!fresh) return null

  const merged = mergeDateResolution(existingResolution(row), fresh, {
    sizeChanged: false,
    forceReprobe: true,
  })
  const columns = resolutionToColumns(merged)
  if (!dateColumnsChanged(columns, row)) return null
  return { columns, localChanged: columns.taken_at_local !== row.taken_at_local }
}

/**
 * 对单行视频/实况资产做「只读计划」：纯函数，方便单测与 dry-run 共用。
 * probe 为 null 表示文件解析失败；vm 为 null 表示 L1 校验未通过。
 */
export function planAssetBackfill(
  row: BackfillAssetRow,
  probe: Mp4Probe | null,
  vm: Mp4VideoMeta | null,
): AssetBackfillPlan {
  const videoRelPath = row.type === 'live' ? row.live_video : row.file_path
  const plan: AssetBackfillPlan = {
    row,
    videoRelPath,
    cidUpdate: null,
    dateUpdate: null,
    colorUncertain: false,
    problems: [],
  }
  if (!videoRelPath) {
    plan.problems.push('缺少视频路径')
    return plan
  }
  if (!probe) {
    plan.problems.push('MP4 解析失败')
    return plan
  }
  plan.colorUncertain = probe.colorUncertain
  if (!vm) {
    plan.problems.push('MP4 L1 校验未通过')
    return plan
  }

  const isLive = row.type === 'live'
  const storedCid = isLive ? row.live_video_cid : row.content_identifier
  if (vm.contentIdentifier) {
    if (!storedCid) {
      if (
        isLive &&
        row.content_identifier &&
        row.content_identifier.toUpperCase() !== vm.contentIdentifier.toUpperCase()
      ) {
        plan.problems.push(`UUID 冲突：主图 ${row.content_identifier} ≠ 视频 ${vm.contentIdentifier}`)
      } else {
        plan.cidUpdate = {
          column: isLive ? 'live_video_cid' : 'content_identifier',
          value: vm.contentIdentifier,
        }
      }
    } else if (storedCid.toUpperCase() !== vm.contentIdentifier.toUpperCase()) {
      plan.problems.push(`UUID 冲突：库内 ${storedCid} ≠ 解析 ${vm.contentIdentifier}`)
    }
  }

  plan.dateUpdate = planDateUpdate(row, vm)
  return plan
}

export interface LibraryPlan {
  lib: LibraryRow
  paths: LibraryPaths
  rows: number
  plans: AssetBackfillPlan[]
  cidFill: number
  videoCidFill: number
  dateUpdates: number
  localDateUpdates: number
  colorUncertainIds: number[]
  coversDoneAt: string | null
  problems: string[]
}

export interface LibraryApplyResult {
  cidUpdated: number
  dateUpdated: number
  ftsUpdated: number
  colorRowsMarked: number
  deletedCacheFiles: string[]
  dataVersion: number | null
}

/** 把一份库的计划写入 DB：只填空白 UUID、只更新有变化的日期列，并同步 FTS / dataVersion。 */
export function applyLibraryPlan(
  db: Database.Database,
  plans: AssetBackfillPlan[],
  cacheDir: string,
): LibraryApplyResult {
  const result: LibraryApplyResult = {
    cidUpdated: 0,
    dateUpdated: 0,
    ftsUpdated: 0,
    colorRowsMarked: 0,
    deletedCacheFiles: [],
    dataVersion: null,
  }
  const updateLiveCid = db.prepare(
    `UPDATE assets SET live_video_cid = ? WHERE id = ? AND (live_video_cid IS NULL OR live_video_cid = '')`,
  )
  const updateVideoCid = db.prepare(
    `UPDATE assets SET content_identifier = ? WHERE id = ? AND (content_identifier IS NULL OR content_identifier = '')`,
  )
  const updateDate = db.prepare(
    `UPDATE assets SET
       taken_at_utc = @taken_at_utc,
       taken_at_local = @taken_at_local,
       tz_offset_minutes = @tz_offset_minutes,
       tz_source = @tz_source,
       date_source = @date_source,
       date_confidence = @date_confidence,
       date_precision = @date_precision,
       date_raw = @date_raw
     WHERE id = @id`,
  )
  const upsertFts = db.prepare(
    `INSERT OR REPLACE INTO assets_fts(rowid, search_text, date_local, date_compact)
     VALUES (?, lower(?), ?, ?)`,
  )
  const markColorUncertain = db.prepare(
    `UPDATE assets
     SET thumb_status = 'pending', thumb_error = NULL, thumb_ignored = 0
     WHERE id = ?`,
  )
  const markDetailPending = db.prepare(`UPDATE assets SET detail_status = 'pending' WHERE id = ?`)

  const pendingDelete: string[] = []
  let changed = 0
  const tx = db.transaction(() => {
    for (const plan of plans) {
      if (plan.problems.length > 0) throw new Error(plan.problems.join('；'))

      if (plan.cidUpdate) {
        const stmt = plan.cidUpdate.column === 'live_video_cid' ? updateLiveCid : updateVideoCid
        const info = stmt.run(plan.cidUpdate.value, plan.row.id)
        if (info.changes !== 1) {
          throw new Error(`UUID 写入未命中空值行 id=${plan.row.id}（可能已被其他进程修改，请重新 dry-run）`)
        }
        result.cidUpdated++
        changed++
      }

      if (plan.dateUpdate) {
        const info = updateDate.run({ ...plan.dateUpdate.columns, id: plan.row.id })
        if (info.changes !== 1) throw new Error(`日期更新未命中 id=${plan.row.id}`)
        if (plan.dateUpdate.localChanged) {
          upsertFts.run(
            plan.row.id,
            plan.row.filename,
            plan.dateUpdate.columns.taken_at_local,
            toDateCompact(plan.dateUpdate.columns.taken_at_local),
          )
          result.ftsUpdated++
        }
        result.dateUpdated++
        changed++
      }

      if (plan.colorUncertain) {
        const gridPath = thumbCachePath('grid', plan.row.id, cacheDir)
        const detailPath = thumbCachePath('detail', plan.row.id, cacheDir)
        if (fs.existsSync(gridPath)) pendingDelete.push(gridPath)
        if (fs.existsSync(detailPath)) {
          pendingDelete.push(detailPath)
          markDetailPending.run(plan.row.id)
        }
        const info = markColorUncertain.run(plan.row.id)
        if (info.changes !== 1) throw new Error(`封面状态重置未命中 id=${plan.row.id}`)
        result.colorRowsMarked++
        changed++
      }
    }
    if (changed > 0) result.dataVersion = bumpDataVersion(db)
  })
  // 只有事务成功提交后才删除旧缓存文件：避免 SQLite 回滚时文件已经被删掉
  tx()
  for (const file of pendingDelete) {
    fs.rmSync(file, { force: true })
    result.deletedCacheFiles.push(file)
  }
  return result
}

async function planLibrary(lib: LibraryRow, paths: LibraryPaths): Promise<LibraryPlan> {
  const db = dbFor(paths)
  const rows = db
    .prepare(
      `SELECT id, type, filename, file_path, live_video, content_identifier, live_video_cid,
              file_mtime, taken_at_utc, taken_at_local, tz_offset_minutes, tz_source,
              date_source, date_confidence, date_precision, date_raw
       FROM assets
       WHERE type IN ('video', 'live')
       ORDER BY id`,
    )
    .all() as BackfillAssetRow[]

  const marker = db.prepare(`SELECT value FROM app_meta WHERE key = ?`).get(COVERS_DONE_KEY) as
    { value: string } | undefined
  const coversDoneAt = marker?.value ?? null

  const plan: LibraryPlan = {
    lib,
    paths,
    rows: rows.length,
    plans: [],
    cidFill: 0,
    videoCidFill: 0,
    dateUpdates: 0,
    localDateUpdates: 0,
    colorUncertainIds: [],
    coversDoneAt,
    problems: [],
  }

  let checked = 0
  for (const row of rows) {
    const videoRelPath = row.type === 'live' ? row.live_video : row.file_path
    let probe: Mp4Probe | null = null
    let vm: Mp4VideoMeta | null = null
    if (videoRelPath) {
      const abs = path.join(lib.library_root, videoRelPath)
      try {
        probe = await probeMp4(abs)
      } catch {
        probe = null
      }
      vm = probe ? validateMp4Probe(probe) : null
    }
    const p = planAssetBackfill(row, probe, vm)
    plan.plans.push(p)
    if (p.cidUpdate) {
      plan.cidFill++
      if (p.cidUpdate.column === 'content_identifier') plan.videoCidFill++
    }
    if (p.dateUpdate) {
      plan.dateUpdates++
      if (p.dateUpdate.localChanged) plan.localDateUpdates++
    }
    if (p.colorUncertain && !coversDoneAt) plan.colorUncertainIds.push(row.id)
    for (const problem of p.problems) {
      plan.problems.push(`id=${row.id} ${videoRelPath ?? row.file_path}：${problem}`)
    }

    checked++
    if (checked % 2000 === 0) {
      console.log(`  [lib${lib.id}] 已检查 ${checked}/${rows.length} 个视频/实况资产…`)
    }
  }
  return plan
}

function printPlan(plan: LibraryPlan): void {
  console.log(`\n=== lib${plan.lib.id}「${plan.lib.name}」dry-run ===`)
  console.log(`  视频/实况资产：${plan.rows}`)
  console.log(
    `  UUID 待补：${plan.cidFill}（实况视频侧 ${plan.cidFill - plan.videoCidFill}，普通视频 ${plan.videoCidFill}）`,
  )
  console.log(`  日期待更新：${plan.dateUpdates}（其中本地显示时间变化 ${plan.localDateUpdates}）`)
  if (plan.coversDoneAt) {
    console.log(`  colorUncertain 封面：已于 ${plan.coversDoneAt} 重建过，跳过`)
  } else {
    console.log(`  colorUncertain 需重建封面：${plan.colorUncertainIds.length}`)
    if (plan.colorUncertainIds.length > 0) {
      console.log(`    ids: ${plan.colorUncertainIds.join(', ')}`)
    }
  }
  console.log(`  解析/校验/冲突问题：${plan.problems.length}`)
  for (const problem of plan.problems.slice(0, 20)) console.log(`    ! ${problem}`)
  if (plan.problems.length > 20) console.log(`    … 其余 ${plan.problems.length - 20} 条省略`)
}

function uniqueBackupDir(cacheRoot: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  let dir = path.join(cacheRoot, 'backups', `mp4-meta-backfill-${stamp}`)
  let n = 1
  while (fs.existsSync(dir)) dir = path.join(cacheRoot, 'backups', `mp4-meta-backfill-${stamp}-${n++}`)
  return dir
}

async function backupAll(plans: LibraryPlan[], backupRoot: string): Promise<void> {
  fs.mkdirSync(backupRoot, { recursive: true })
  const metaDest = path.join(backupRoot, 'meta.db')
  await getMetaDb().backup(metaDest)
  if (!isCacheUsable(metaDest)) throw new Error(`meta.db 备份失败：${metaDest}`)

  for (const plan of plans) {
    const dest = path.join(backupRoot, `lib${plan.lib.id}`, 'library.db')
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    await dbFor(plan.paths).backup(dest)
    if (!isCacheUsable(dest)) throw new Error(`lib${plan.lib.id} 数据库备份失败：${dest}`)

    for (const id of plan.colorUncertainIds) {
      for (const size of ['grid', 'detail'] as const) {
        const src = thumbCachePath(size, id, plan.paths.cacheDir)
        if (!fs.existsSync(src)) continue
        const dst = path.join(backupRoot, `lib${plan.lib.id}`, 'thumbs', size, `${id}.webp`)
        fs.mkdirSync(path.dirname(dst), { recursive: true })
        fs.copyFileSync(src, dst)
      }
    }
  }
  console.log(`\n✓ 已备份到：${backupRoot}`)
}

async function applyAll(plans: LibraryPlan[], backupRoot: string): Promise<void> {
  await backupAll(plans, backupRoot)
  for (const plan of plans) {
    const before = Date.now()
    const result = applyLibraryPlan(dbFor(plan.paths), plan.plans, plan.paths.cacheDir)
    console.log(`\n=== lib${plan.lib.id}「${plan.lib.name}」已写入 ===`)
    console.log(`  UUID 回填：${result.cidUpdated}`)
    console.log(`  日期更新：${result.dateUpdated}（FTS 同步 ${result.ftsUpdated}）`)
    console.log(
      `  colorUncertain 封面重置：${result.colorRowsMarked}（删旧缓存 ${result.deletedCacheFiles.length} 个）`,
    )
    console.log(`  dataVersion：${result.dataVersion ?? '未变化'}`)

    if (plan.colorUncertainIds.length > 0) {
      await runWithLibrary(plan.paths, async () => {
        for (const id of plan.colorUncertainIds) {
          const out = await ensureThumbnail(id, 'grid', 'background')
          const gridPath = thumbCachePath('grid', id, plan.paths.cacheDir)
          if (!out || !isCacheUsable(gridPath)) {
            throw new Error(`lib${plan.lib.id} id=${id} grid 封面重建失败`)
          }
        }
      })
      const db = dbFor(plan.paths)
      for (const id of plan.colorUncertainIds) {
        const state = db.prepare(`SELECT thumb_status, thumb_error FROM assets WHERE id = ?`).get(id) as
          { thumb_status: string; thumb_error: string | null } | undefined
        if (!state || state.thumb_status !== 'done' || state.thumb_error) {
          throw new Error(`lib${plan.lib.id} id=${id} 封面状态异常：${JSON.stringify(state ?? null)}`)
        }
      }
      console.log(`  grid 封面已重建：${plan.colorUncertainIds.length} 个`)
      // 封面重建完成并校验通过后再记标记：中途失败时下次重跑仍会重做，不会误以为已完成
      db.prepare(`INSERT OR REPLACE INTO app_meta(key, value) VALUES (?, ?)`).run(
        COVERS_DONE_KEY,
        new Date().toISOString(),
      )
    }
    console.log(`  耗时：${((Date.now() - before) / 1000).toFixed(1)}s`)
  }
}

function parseArgs(argv: string[]): { apply: boolean; libraryIds: number[] | null } {
  const apply = argv.includes('--apply')
  const idx = argv.indexOf('--library')
  let libraryIds: number[] | null = null
  if (idx >= 0) {
    const raw = argv[idx + 1]
    if (!raw || raw.startsWith('--')) throw new Error('--library 需要传入库 id（可逗号分隔）')
    libraryIds = raw.split(',').map((s) => {
      const n = Number(s.trim())
      if (!Number.isInteger(n) || n <= 0) throw new Error(`非法库 id：${s}`)
      return n
    })
  }
  return { apply, libraryIds }
}

async function main(): Promise<void> {
  const { apply, libraryIds } = parseArgs(process.argv.slice(2))
  // 打开注册表只读查询库列表（运行迁移是读取既有库的常规入口；本脚本不写 meta.db）
  const libs = listLibraries().filter((lib) => !libraryIds || libraryIds.includes(lib.id))
  if (libs.length === 0) throw new Error('没有找到可处理的照片库')
  if (libraryIds) {
    const missing = libraryIds.filter((id) => !libs.some((lib) => lib.id === id))
    if (missing.length > 0) throw new Error(`找不到照片库：${missing.join(', ')}`)
  }

  console.log(
    `[backfill-mp4-meta] 模式：${apply ? 'APPLY（会写库）' : 'DRY-RUN（只读）'}；库：${libs
      .map((l) => `lib${l.id}「${l.name}」`)
      .join('、')}`,
  )
  if (apply) console.log('  请确认后端调试进程已停止，避免旧进程缓存与本次写入互相覆盖。')

  const plans: LibraryPlan[] = []
  for (const lib of libs) {
    const paths = libraryPathsOf(lib)
    if (!fs.existsSync(paths.dbPath)) {
      console.log(`\n=== lib${lib.id}「${lib.name}」跳过：数据库不存在 ${paths.dbPath} ===`)
      continue
    }
    console.log(`\n[lib${lib.id}] 正在逐文件解析视频元数据…`)
    const plan = await planLibrary(lib, paths)
    printPlan(plan)
    plans.push(plan)
  }

  const totalProblems = plans.reduce((n, p) => n + p.problems.length, 0)
  const totalWork = plans.reduce((n, p) => n + p.cidFill + p.dateUpdates + p.colorUncertainIds.length, 0)
  console.log(`\n合计待处理项：${totalWork}；问题：${totalProblems}`)

  if (!apply) {
    console.log('DRY-RUN 完成：未写入数据库、未删除任何缓存。加 --apply 才会执行。')
    return
  }
  if (totalProblems > 0) {
    throw new Error('计划阶段存在解析失败/校验失败/UUID 冲突，已中止 --apply，未写入任何数据')
  }
  if (totalWork === 0) {
    console.log('所有目标项均已就绪，无需写入。')
    return
  }

  const backupRoot = uniqueBackupDir(path.dirname(config.metaDbPath))
  await applyAll(plans, backupRoot)
  console.log(`\n✓ 回填完成。备份目录：${backupRoot}`)
}

const isDirectRun =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isDirectRun) {
  main()
    .catch((err) => {
      log.error(`回填失败：${err instanceof Error ? err.message : String(err)}`)
      process.exitCode = 1
    })
    .finally(() => {
      closeDb()
      closeMetaDb()
    })
}
