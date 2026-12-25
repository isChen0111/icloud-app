/**
 * 扫描媒体文件清单（library.db v7 的 `media_manifest` 表）
 *
 * 清单记录上一次成功扫描时磁盘上的全部媒体文件（主资产 + 实况伴生视频）及其
 * `size + mtime`。启动、切库、watcher、导入等自动扫描先拿当前磁盘集合与它对比：
 *   - 无差异且清单有效 → 跳过探测/入库/删除对账，仅做缩略图收尾；
 *   - 有差异 → 只探测新增/变化文件，未变化文件复用库内已有元数据；
 *   - 清单缺失/不完整/覆盖不一致 → 完整重探并重建清单。
 *
 * 路径统一存正斜杠（与 `fingerprintMediaPaths` 同口径）；`assets.file_path` 在
 * Windows 上可能是反斜杠，因此做覆盖校验时在 SQL 里 `replace(..., '\', '/')`。
 */
import type Database from 'better-sqlite3'
import type { RawFile } from './types.js'

export const SCAN_MANIFEST_KEY = 'scan_manifest_v2'
export const SCAN_MANIFEST_VERSION = 2

export interface ManifestHeader {
  v: number
  complete: boolean
  savedAt: number
}

export interface MediaManifestEntry {
  /** 相对库根，正斜杠 */
  relPath: string
  kind: 'image' | 'video'
  size: number
  mtimeMs: number
}

export interface ManifestDiff {
  added: string[]
  changed: string[]
  deleted: string[]
}

export function manifestKey(relPath: string): string {
  return relPath.replace(/\\/g, '/')
}

export function readManifestHeader(db: Database.Database): ManifestHeader | null {
  try {
    const row = db.prepare(`SELECT value FROM app_meta WHERE key = ?`).get(SCAN_MANIFEST_KEY) as
      { value: string } | undefined
    if (!row) return null
    const parsed = JSON.parse(row.value) as Partial<ManifestHeader>
    if (parsed.v !== SCAN_MANIFEST_VERSION || typeof parsed.complete !== 'boolean') return null
    return {
      v: parsed.v,
      complete: parsed.complete,
      savedAt: typeof parsed.savedAt === 'number' ? parsed.savedAt : 0,
    }
  } catch {
    return null
  }
}

function writeManifestHeader(db: Database.Database, header: ManifestHeader): void {
  db.prepare(
    `INSERT INTO app_meta (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(SCAN_MANIFEST_KEY, JSON.stringify(header))
}

export function readMediaManifest(db: Database.Database): Map<string, MediaManifestEntry> {
  const rows = db.prepare(`SELECT rel_path, kind, size, mtime_ms FROM media_manifest`).all() as {
    rel_path: string
    kind: string
    size: number
    mtime_ms: number
  }[]
  const out = new Map<string, MediaManifestEntry>()
  for (const r of rows) {
    out.set(r.rel_path, {
      relPath: r.rel_path,
      kind: r.kind === 'video' ? 'video' : 'image',
      size: r.size,
      mtimeMs: r.mtime_ms,
    })
  }
  return out
}

export interface ManifestValidationInput {
  traversalComplete: boolean
  statFailedCount: number
  scanLimit: number
}

export interface ManifestValidationResult {
  ok: boolean
  reason?: string
}

/**
 * 清单是否可信任。除头信息/遍历完整性外，还要核对清单与 assets 的覆盖关系，
 * 防止「清单说没变、但资产行缺了一条」被直接跳过。
 */
export function validateManifest(
  db: Database.Database,
  input: ManifestValidationInput,
  manifest?: ReadonlyMap<string, MediaManifestEntry>,
): ManifestValidationResult {
  const header = readManifestHeader(db)
  if (!header) return { ok: false, reason: '缺少清单头信息' }
  if (header.v !== SCAN_MANIFEST_VERSION) return { ok: false, reason: `清单版本不符：${header.v}` }
  if (!header.complete) return { ok: false, reason: '上次扫描未完整完成' }
  if (input.scanLimit > 0) return { ok: false, reason: '启用了扫描数量截断' }
  if (!input.traversalComplete) return { ok: false, reason: '目录遍历不完整' }
  if (input.statFailedCount > 0) return { ok: false, reason: `${input.statFailedCount} 个文件 stat 失败` }

  // 覆盖校验放在 JS 里做集合比对，不用 SQL 的 replace() 做 JOIN：
  // 万级清单 × 万级资产在 SQLite 里会退化成平方级比较（实测单次校验可拖慢到分钟级），
  // 而把 12k 行资产路径和 20k 行清单读进内存做 Set 比对只需要几十毫秒。
  const entries = manifest ?? readMediaManifest(db)
  const rows = db.prepare(`SELECT file_path, live_video, file_size, file_mtime FROM assets`).all() as {
    file_path: string
    live_video: string | null
    file_size: number | null
    file_mtime: number | null
  }[]

  const covered = new Set<string>()
  let missingMain = 0
  let missingLive = 0
  let nullSignature = 0
  for (const r of rows) {
    if (r.file_size == null || r.file_mtime == null) nullSignature++
    const mainKey = manifestKey(r.file_path)
    covered.add(mainKey)
    if (!entries.has(mainKey)) missingMain++
    if (r.live_video) {
      const liveKey = manifestKey(r.live_video)
      covered.add(liveKey)
      if (!entries.has(liveKey)) missingLive++
    }
  }
  if (missingMain > 0) return { ok: false, reason: `${missingMain} 个资产主文件不在清单中` }
  if (missingLive > 0) return { ok: false, reason: `${missingLive} 个实况伴生视频不在清单中` }
  let uncovered = 0
  for (const key of entries.keys()) {
    if (!covered.has(key)) uncovered++
  }
  if (uncovered > 0) return { ok: false, reason: `${uncovered} 个清单文件未被任何资产引用` }
  if (nullSignature > 0) return { ok: false, reason: `${nullSignature} 个资产缺少文件签名` }

  return { ok: true }
}

export function diffManifest(
  files: readonly RawFile[],
  entries: ReadonlyMap<string, MediaManifestEntry>,
): ManifestDiff {
  const added: string[] = []
  const changed: string[] = []
  const deleted: string[] = []
  const seen = new Set<string>()

  for (const f of files) {
    const key = manifestKey(f.relPath)
    seen.add(key)
    const old = entries.get(key)
    if (!old) {
      added.push(key)
      continue
    }
    if (old.size !== f.size || old.mtimeMs !== f.mtimeMs || old.kind !== f.kind) changed.push(key)
  }
  for (const key of entries.keys()) {
    if (!seen.has(key)) deleted.push(key)
  }
  return { added, changed, deleted }
}

export function hasManifestChanges(diff: ManifestDiff): boolean {
  return diff.added.length > 0 || diff.changed.length > 0 || diff.deleted.length > 0
}

/** 当前文件集合中，按清单判定没有变化的路径集合（正斜杠） */
export function unchangedKeysOf(files: readonly RawFile[], diff: ManifestDiff): Set<string> {
  const changedOrAdded = new Set([...diff.added, ...diff.changed])
  const unchanged = new Set<string>()
  for (const f of files) {
    const key = manifestKey(f.relPath)
    if (!changedOrAdded.has(key)) unchanged.add(key)
  }
  return unchanged
}

/**
 * 用当前文件集合整体替换清单，并在同一事务中把清单头信息置为完整。
 * 只在扫描成功且允许完整对账（无 SCAN_LIMIT / 遍历完整 / 无 stat 失败 / 无不可读资产）时调用。
 */
export function saveMediaManifest(db: Database.Database, files: readonly RawFile[]): void {
  const tx = db.transaction(() => {
    db.prepare(`DELETE FROM media_manifest`).run()
    const insert = db.prepare(
      `INSERT INTO media_manifest (rel_path, kind, size, mtime_ms) VALUES (?, ?, ?, ?)`,
    )
    for (const f of files) {
      insert.run(manifestKey(f.relPath), f.kind, f.size, f.mtimeMs)
    }
    writeManifestHeader(db, {
      v: SCAN_MANIFEST_VERSION,
      complete: true,
      savedAt: Date.now(),
    })
  })
  tx()
}

/**
 * 增量登记专用：把已成功入库的文件合并进清单（新增或更新签名），不改清单头。
 *
 * 只对已存在 `complete=true` 清单的库才有意义：这样后续扫描看清单时新文件不再算差异，
 * 收尾全量扫描只需做删除/配对对账；若清单本就不完整，下一次全量扫描会完整重建。
 */
export function upsertMediaManifest(db: Database.Database, files: readonly RawFile[]): void {
  if (files.length === 0) return
  const tx = db.transaction(() => {
    const stmt = db.prepare(
      `INSERT INTO media_manifest (rel_path, kind, size, mtime_ms) VALUES (?, ?, ?, ?)
       ON CONFLICT(rel_path) DO UPDATE SET
         kind = excluded.kind, size = excluded.size, mtime_ms = excluded.mtime_ms`,
    )
    for (const f of files) {
      stmt.run(manifestKey(f.relPath), f.kind, f.size, f.mtimeMs)
    }
  })
  tx()
}

/** 标记清单不可信（头信息置 incomplete），下一次自动扫描将完整重探并重建。 */
export function markManifestIncomplete(db: Database.Database): void {
  const header = readManifestHeader(db)
  if (!header || !header.complete) return
  writeManifestHeader(db, { v: SCAN_MANIFEST_VERSION, complete: false, savedAt: Date.now() })
}

/**
 * 删除资产时同步移除其主文件和实况伴生视频的清单行。
 * 只删索引，不碰磁盘文件；文件若仍然存在，下次扫描会按「新增文件」重新入库。
 */
export function deleteManifestPaths(
  db: Database.Database,
  relPaths: readonly (string | null | undefined)[],
): void {
  const del = db.prepare(`DELETE FROM media_manifest WHERE rel_path = ?`)
  for (const rel of relPaths) {
    if (!rel) continue
    del.run(manifestKey(rel))
  }
}

/**
 * 文件在库内改名/迁移后同步清单键（视频迁移使用）。
 * 找不到旧清单行说明清单本就不可信或为旧库，标记 incomplete 让下次扫描重探。
 */
export function moveManifestEntry(db: Database.Database, oldRel: string, newRel: string): void {
  const oldKey = manifestKey(oldRel)
  const newKey = manifestKey(newRel)
  const row = db.prepare(`SELECT kind, size, mtime_ms FROM media_manifest WHERE rel_path = ?`).get(oldKey) as
    { kind: string; size: number; mtime_ms: number } | undefined
  if (!row) {
    markManifestIncomplete(db)
    return
  }
  if (oldKey === newKey) return
  db.prepare(`DELETE FROM media_manifest WHERE rel_path = ?`).run(oldKey)
  db.prepare(
    `INSERT INTO media_manifest (rel_path, kind, size, mtime_ms) VALUES (?, ?, ?, ?)
     ON CONFLICT(rel_path) DO UPDATE SET
       kind = excluded.kind, size = excluded.size, mtime_ms = excluded.mtime_ms`,
  ).run(newKey, row.kind, row.size, row.mtime_ms)
}
