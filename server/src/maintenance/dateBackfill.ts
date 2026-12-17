/**
 * 一次性日期数据回填（旧库 v8 迁移后的 legacy 行升级为统一日期解析结果）
 *
 * 设计目标：
 *  - **不碰原始文件**：只读取元数据并更新 library.db + FTS；不写 EXIF、不改名/删除文件、不动缩略图缓存。
 *  - **可预演**：apply=false 时打开只读连接，不执行迁移、不写任何表，只输出变更计划与统计。
 *  - **可续跑**：默认只处理 `taken_at_utc IS NULL OR taken_at_local IS NULL OR date_source='legacy'
 *    OR tz_source='legacy'` 的行；每批独立事务，中断后重跑继续处理剩下的 legacy 行。
 *  - **可核验**：写入后做全库日期列一致性、UTC/本地换算、FTS 全量比对、月份聚合与首页排序校验。
 */
import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import { readImageMeta, readVideoFullMeta, type VideoMeta } from '../metadata/index.js'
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
import { toDateCompact, toLocalIso } from '../utils/date.js'
import { createLogger } from '../core/logger.js'

const log = createLogger('date-backfill')

export const BACKFILL_BATCH_SIZE = 100
export const BACKFILL_CONCURRENCY = 4

const FALLBACK_SOURCES: ReadonlySet<string> = new Set([
  'mtime',
  'mtime-upload-fallback',
  'icloudpd-asset-date',
  'directory-mtime',
])

const VALID_DATE_SOURCES: ReadonlySet<string> = new Set([
  'exif-datetime',
  'exif-icloudpd-patched',
  'exif-create',
  'video-apple-creation',
  'video-creation',
  'live-pair-video',
  'icloudpd-asset-date',
  'directory-mtime',
  'mtime',
  'mtime-upload-fallback',
])
const VALID_CONFIDENCES: ReadonlySet<string> = new Set(['high', 'medium', 'low'])
const VALID_PRECISIONS: ReadonlySet<string> = new Set(['second', 'subsecond', 'day'])
const VALID_TZ_SOURCES: ReadonlySet<string> = new Set([
  'exif-offset',
  'apple-offset',
  'library-machine',
  'assumed-machine',
  'unknown',
])

export interface BackfillRow {
  id: number
  file_path: string
  type: string
  filename: string
  live_video: string | null
  date_taken: string | null
  file_size: number | null
  file_mtime: number | null
  taken_at_utc: string | null
  taken_at_local: string | null
  tz_offset_minutes: number | null
  tz_source: string | null
  date_source: string | null
  date_confidence: string | null
  date_precision: string | null
  date_raw: string | null
}

export type ProbeStatus =
  | 'ok'
  | 'missing'
  | 'unreadable'
  | 'unsafe-path'
  | 'video-probe-failed'
  | 'changed-during-read'
  | 'undated'

export interface ProbeOutcome {
  status: ProbeStatus
  resolution?: DateResolution | null
  /** 磁盘签名与库里记录不一致（仍会按当前磁盘真实元数据重算，报告中计数提示） */
  signatureChanged?: boolean
  usedPairedVideo?: boolean
  error?: string
}

export type DateProbeFn = (row: BackfillRow, rootDir: string) => Promise<ProbeOutcome>

export interface BackfillDateValues {
  dateTaken: string
  takenAtUtc: string
  takenAtLocal: string
  tzOffsetMinutes: number
  tzSource: string
  dateSource: string
  dateConfidence: string
  datePrecision: string
  dateRaw: string | null
}

export interface BackfillChange {
  id: number
  filePath: string
  fileName: string
  old: BackfillDateValues
  new: BackfillDateValues
  signatureChanged: boolean
  usedPairedVideo: boolean
}

export interface SkippedRow {
  id: number
  filePath: string
  status: Exclude<ProbeStatus, 'ok'>
  detail?: string
}

export interface BackfillVerification {
  ok: boolean
  totalAssets: number
  /** 各分项问题计数（正常应全为 0） */
  problems: {
    nullDateColumns: number
    legacySource: number
    invalidDateSource: number
    invalidConfidence: number
    invalidPrecision: number
    invalidTzSource: number
    invalidTzOffset: number
    invalidUtcFormat: number
    invalidLocalFormat: number
    utcLocalMismatch: number
    tzOffsetMismatch: number
    dateTakenMismatch: number
    ftsMissingRows: number
    ftsExtraRows: number
    ftsDateMismatch: number
    ftsDateCompactMismatch: number
    ftsSearchTextMismatch: number
    monthGroupMismatch: number
    pageSortMismatch: number
  }
  monthCount: number
  firstPageCount: number
  samples: string[]
}

export interface BackfillReport {
  libraryRoot: string
  dbPath: string
  mode: 'dry-run' | 'apply'
  allRows: boolean
  startedAt: string
  finishedAt: string
  totalAssets: number
  targets: number
  processed: number
  updated: number
  unchanged: number
  skipped: number
  /** 旧本地时间与新鲜解析结果（本地壁钟日期部分）不同的行数 */
  localDateChanged: number
  signatureChanged: number
  pairedVideoUsed: number
  bySource: Record<string, number>
  skippedByStatus: Record<string, number>
  skippedRows: SkippedRow[]
  changes: BackfillChange[]
  verification: BackfillVerification | null
  backup?: { path: string; bytes: number; rows: number }
  reportPath?: string
}

export interface RunOptions {
  rootDir: string
  apply: boolean
  /** true = 重算全部行（非 legacy 行按稳定性合并规则）；默认只处理旧/缺日期列的行 */
  allRows?: boolean
  batchSize?: number
  concurrency?: number
  probe?: DateProbeFn
  onProgress?: (p: { done: number; total: number; updated: number; skipped: number }) => void
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** 安全拼库内绝对路径：禁止 `..` 越出照片根目录 */
export function safeLibraryPath(rootDir: string, relPath: string): string | null {
  if (!relPath || path.isAbsolute(relPath) || /^[a-zA-Z]:/.test(relPath)) return null
  const root = path.resolve(rootDir)
  const abs = path.resolve(root, relPath)
  const rel = path.relative(root, abs)
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null
  return abs
}

function videoMetaOf(full: Awaited<ReturnType<typeof readVideoFullMeta>>): VideoMeta {
  return {
    duration: full.duration,
    width: full.width,
    height: full.height,
    creationTime: full.creationTime,
    appleCreationDate: full.appleCreationDate,
    contentIdentifier: full.contentIdentifier,
  }
}

/** 视频探测失败重试一次（瞬时超时/杀进程不应把整行降级成 mtime 兜底） */
async function readVideoStrict(absPath: string): Promise<Awaited<ReturnType<typeof readVideoFullMeta>>> {
  let full = await readVideoFullMeta(absPath)
  if (!full.ok) {
    await new Promise((resolve) => setTimeout(resolve, 250))
    full = await readVideoFullMeta(absPath)
  }
  return full
}

/**
 * 从磁盘真实文件解析日期（与扫描/导入同一套统一 resolver）。
 *
 * 与扫描的差别：
 *  - 视频一律走 ffprobe 并校验 ok/重试一次，避免纯 JS 解析偶发偏差或探测失败时静默降级 mtime；
 *  - 读取前后各 stat 一次，期间文件被写入/替换（同步/拷贝中）则跳过，不写入半成品日期；
 *  - 实况主图只有在自身落入兜底时才读取配对 MOV 的元数据（与 resolver 规则一致）。
 */
export async function probeAssetDateFromDisk(row: BackfillRow, rootDir: string): Promise<ProbeOutcome> {
  const relPath = row.file_path.replace(/\\/g, '/')
  const absPath = safeLibraryPath(rootDir, relPath)
  if (!absPath) return { status: 'unsafe-path' }

  let before: fs.Stats
  try {
    before = fs.statSync(absPath)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    return { status: code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'unreadable', error: errMessage(err) }
  }
  if (!before.isFile()) return { status: 'unreadable', error: '不是普通文件' }

  const size = before.size
  const mtimeMs = Math.trunc(before.mtimeMs)
  const signatureChanged =
    (row.file_size != null && row.file_size !== size) ||
    (row.file_mtime != null && row.file_mtime !== mtimeMs)
  const base = { signatureChanged }

  let resolution: DateResolution | null = null
  let usedPairedVideo = false

  if (row.type === 'video') {
    const full = await readVideoStrict(absPath)
    if (!full.ok) {
      return { ...base, status: 'video-probe-failed', error: 'ffprobe 读取失败（已重试一次）' }
    }
    resolution = resolveMediaDate({
      kind: 'video',
      videoMeta: videoMetaOf(full),
      relPath,
      mtimeMs,
    })
  } else {
    const imageMeta = await readImageMeta(absPath)
    resolution = resolveMediaDate({
      kind: 'image',
      imageMeta,
      relPath,
      mtimeMs,
    })
    if (row.live_video && (!resolution || FALLBACK_SOURCES.has(resolution.dateSource))) {
      const pairAbs = safeLibraryPath(rootDir, row.live_video.replace(/\\/g, '/'))
      if (pairAbs) {
        try {
          const pairStat = fs.statSync(pairAbs)
          if (pairStat.isFile()) {
            const full = await readVideoStrict(pairAbs)
            if (full.ok) {
              usedPairedVideo = true
              resolution = resolveMediaDate({
                kind: 'image',
                imageMeta,
                pairedVideoMeta: videoMetaOf(full),
                relPath,
                mtimeMs,
              })
            }
          }
        } catch {
          // 配对视频缺失/不可读：保留主图结果（resolver 本身的兜底链仍生效）
        }
      }
    }
  }

  // 读取期间若文件被改写，丢弃本次结果，避免把不一致的元数据写进库
  let after: fs.Stats
  try {
    after = fs.statSync(absPath)
  } catch (err) {
    return { ...base, status: 'changed-during-read', error: `读取后 stat 失败: ${errMessage(err)}` }
  }
  if (after.size !== size || Math.trunc(after.mtimeMs) !== mtimeMs) {
    return { ...base, status: 'changed-during-read' }
  }
  if (!resolution) return { ...base, status: 'undated' }
  return { ...base, status: 'ok', resolution, usedPairedVideo }
}

function tableExists(db: Database.Database, name: string): boolean {
  return !!db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name=?`).get(name)
}

function columnSet(db: Database.Database, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]
  return new Set(rows.map((r) => r.name))
}

/**
 * 读取待回填行。兼容尚未跑 v8 的旧库（dry-run 只读时新列可能不存在，按 NULL 读出）。
 */
export function loadBackfillRows(db: Database.Database, allRows: boolean): BackfillRow[] {
  if (!tableExists(db, 'assets')) throw new Error('数据库中没有 assets 表，拒绝执行')
  const cols = columnSet(db, 'assets')
  const expr = (name: string): string => (cols.has(name) ? name : `NULL AS ${name}`)
  const hasNewCols =
    cols.has('taken_at_local') &&
    cols.has('taken_at_utc') &&
    cols.has('tz_offset_minutes') &&
    cols.has('tz_source') &&
    cols.has('date_source')
  const where =
    allRows || !hasNewCols
      ? ''
      : `WHERE taken_at_utc IS NULL OR taken_at_local IS NULL OR tz_offset_minutes IS NULL
           OR date_source IS NULL OR date_source = 'legacy'
           OR tz_source IS NULL OR tz_source = 'legacy'`
  return db
    .prepare(
      `SELECT id, file_path, type, filename, live_video, date_taken, file_size, file_mtime,
              ${expr('taken_at_utc')}, ${expr('taken_at_local')}, ${expr('tz_offset_minutes')},
              ${expr('tz_source')}, ${expr('date_source')}, ${expr('date_confidence')},
              ${expr('date_precision')}, ${expr('date_raw')}
       FROM assets ${where} ORDER BY id ASC`,
    )
    .all() as BackfillRow[]
}

/** 从行内新列还原 DateResolution（用于 --all-rows 的稳定性合并；legacy/不完整返回 null） */
function existingResolutionOf(row: BackfillRow): DateResolution | null {
  if (!row.taken_at_utc || !row.taken_at_local || row.tz_offset_minutes == null) return null
  if (!row.date_source || row.date_source === 'legacy') return null
  if (!row.date_confidence || !row.date_precision || !row.tz_source) return null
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

function oldValuesOf(row: BackfillRow): BackfillDateValues {
  return {
    dateTaken: row.date_taken ?? '',
    takenAtUtc: row.taken_at_utc ?? '',
    takenAtLocal: row.taken_at_local ?? '',
    tzOffsetMinutes: row.tz_offset_minutes ?? -1,
    tzSource: row.tz_source ?? '',
    dateSource: row.date_source ?? '',
    dateConfidence: row.date_confidence ?? '',
    datePrecision: row.date_precision ?? '',
    dateRaw: row.date_raw,
  }
}

function newValuesOf(res: DateResolution): BackfillDateValues {
  const c = resolutionToColumns(res)
  return {
    dateTaken: c.taken_at_local,
    takenAtUtc: c.taken_at_utc,
    takenAtLocal: c.taken_at_local,
    tzOffsetMinutes: c.tz_offset_minutes,
    tzSource: c.tz_source,
    dateSource: c.date_source,
    dateConfidence: c.date_confidence,
    datePrecision: c.date_precision,
    dateRaw: c.date_raw,
  }
}

function sameValues(a: BackfillDateValues, b: BackfillDateValues): boolean {
  return (
    a.dateTaken === b.dateTaken &&
    a.takenAtUtc === b.takenAtUtc &&
    a.takenAtLocal === b.takenAtLocal &&
    a.tzOffsetMinutes === b.tzOffsetMinutes &&
    a.tzSource === b.tzSource &&
    a.dateSource === b.dateSource &&
    a.dateConfidence === b.dateConfidence &&
    a.datePrecision === b.datePrecision &&
    a.dateRaw === b.dateRaw
  )
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length)
  let cursor = 0
  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, async () => {
    for (;;) {
      const i = cursor++
      if (i >= items.length) return
      out[i] = await fn(items[i], i)
    }
  })
  await Promise.all(workers)
  return out
}

function applyBatch(db: Database.Database, changes: BackfillChange[]): void {
  if (changes.length === 0) return
  if (!tableExists(db, 'assets_fts')) throw new Error('assets_fts 表不存在，拒绝写入')
  const update = db.prepare(
    `UPDATE assets SET date_taken=?, taken_at_utc=?, taken_at_local=?, tz_offset_minutes=?,
       tz_source=?, date_source=?, date_confidence=?, date_precision=?, date_raw=? WHERE id=?`,
  )
  const upsertFts = db.prepare(
    `INSERT OR REPLACE INTO assets_fts(rowid, search_text, date_taken, date_compact)
     VALUES (?, lower(?), ?, ?)`,
  )
  const run = db.transaction((batch: BackfillChange[]) => {
    for (const c of batch) {
      const n = update.run(
        c.new.dateTaken,
        c.new.takenAtUtc,
        c.new.takenAtLocal,
        c.new.tzOffsetMinutes,
        c.new.tzSource,
        c.new.dateSource,
        c.new.dateConfidence,
        c.new.datePrecision,
        c.new.dateRaw,
        c.id,
      ).changes
      if (n !== 1) throw new Error(`资产 id=${c.id} 更新影响行数为 ${n}，已回滚本批次`)
      upsertFts.run(c.id, c.fileName, c.new.dateTaken, toDateCompact(c.new.dateTaken))
    }
  })
  run(changes)
}

/** SQLite ASCII lower（与 SQL lower() 对齐，避免 Unicode 大小写差异误报） */
function asciiLower(s: string): string {
  return s.replace(/[A-Z]/g, (c) => c.toLowerCase())
}

/**
 * 升级后全量校验：日期列完整性、枚举合法性、UTC↔本地换算、兼容列一致、FTS 全量逐行比对、
 * 月份聚合与照片墙首页排序 SQL 可执行且有序。
 */
export function verifyLibraryDates(db: Database.Database): BackfillVerification {
  const problems: BackfillVerification['problems'] = {
    nullDateColumns: 0,
    legacySource: 0,
    invalidDateSource: 0,
    invalidConfidence: 0,
    invalidPrecision: 0,
    invalidTzSource: 0,
    invalidTzOffset: 0,
    invalidUtcFormat: 0,
    invalidLocalFormat: 0,
    utcLocalMismatch: 0,
    tzOffsetMismatch: 0,
    dateTakenMismatch: 0,
    ftsMissingRows: 0,
    ftsExtraRows: 0,
    ftsDateMismatch: 0,
    ftsDateCompactMismatch: 0,
    ftsSearchTextMismatch: 0,
    monthGroupMismatch: 0,
    pageSortMismatch: 0,
  }
  const samples: string[] = []
  const note = (msg: string): void => {
    if (samples.length < 40) samples.push(msg)
  }
  const rows = db
    .prepare(
      `SELECT id, file_path, filename, date_taken, taken_at_utc, taken_at_local, tz_offset_minutes,
              tz_source, date_source, date_confidence, date_precision, date_raw
       FROM assets ORDER BY id ASC`,
    )
    .all() as (BackfillRow & { id: number; file_path: string; filename: string })[]
  const totalAssets = rows.length
  const assetById = new Map<number, (typeof rows)[number]>()

  for (const r of rows) {
    assetById.set(r.id, r)
    if (
      !r.taken_at_utc ||
      !r.taken_at_local ||
      r.tz_offset_minutes == null ||
      !r.tz_source ||
      !r.date_source ||
      !r.date_confidence ||
      !r.date_precision
    ) {
      problems.nullDateColumns++
      note(`id=${r.id} 日期新列缺失`)
      continue
    }
    if (r.date_source === 'legacy' || r.tz_source === 'legacy') {
      problems.legacySource++
      note(`id=${r.id} 仍为 legacy 来源`)
    }
    if (!VALID_DATE_SOURCES.has(r.date_source)) {
      problems.invalidDateSource++
      note(`id=${r.id} 非法 date_source=${r.date_source}`)
    }
    if (!VALID_CONFIDENCES.has(r.date_confidence)) problems.invalidConfidence++
    if (!VALID_PRECISIONS.has(r.date_precision)) problems.invalidPrecision++
    if (!VALID_TZ_SOURCES.has(r.tz_source)) problems.invalidTzSource++
    if (!Number.isInteger(r.tz_offset_minutes) || r.tz_offset_minutes < -840 || r.tz_offset_minutes > 840) {
      problems.invalidTzOffset++
    }

    const utcMs = Date.parse(r.taken_at_utc)
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(r.taken_at_utc) || Number.isNaN(utcMs)) {
      problems.invalidUtcFormat++
      note(`id=${r.id} taken_at_utc 格式非法: ${r.taken_at_utc}`)
      continue
    }
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/.test(r.taken_at_local)) {
      problems.invalidLocalFormat++
      note(`id=${r.id} taken_at_local 格式非法: ${r.taken_at_local}`)
      continue
    }
    const localMs = Date.parse(r.taken_at_local)
    const expectedLocal = toLocalIso(new Date(utcMs))
    const expectedOffset = -new Date(utcMs).getTimezoneOffset()
    // taken_at_local / toLocalIso 只保留到秒（见 utils/date.ts），而 taken_at_utc 可带亚秒毫秒：
    // 同一秒内应视为一致，否则所有带亚秒 EXIF 的照片都会被误报（实测 8113 行）。
    const utcSecondMs = Math.floor(utcMs / 1000) * 1000
    if (
      Number.isNaN(localMs) ||
      localMs !== utcSecondMs ||
      expectedLocal !== r.taken_at_local
    ) {
      problems.utcLocalMismatch++
      note(`id=${r.id} 本地时间${r.taken_at_local}与 UTC${r.taken_at_utc}不一致（期望 ${expectedLocal}）`)
    }
    if (r.tz_offset_minutes !== expectedOffset) {
      problems.tzOffsetMismatch++
      note(`id=${r.id} tz_offset_minutes=${r.tz_offset_minutes} 期望 ${expectedOffset}`)
    }
    if (r.date_taken !== r.taken_at_local) {
      problems.dateTakenMismatch++
      note(`id=${r.id} date_taken 与 taken_at_local 不一致`)
    }
  }

  // FTS 全量逐行比对
  let ftsMissingRows = 0
  let ftsExtraRows = 0
  if (!tableExists(db, 'assets_fts')) {
    note('assets_fts 表不存在')
    problems.ftsMissingRows = totalAssets
  } else {
    const ftsRows = db
      .prepare(`SELECT rowid AS id, search_text, date_taken, date_compact FROM assets_fts`)
      .all() as { id: number; search_text: string; date_taken: string; date_compact: string }[]
    const ftsById = new Map(ftsRows.map((f) => [f.id, f]))
    for (const r of rows) {
      const f = ftsById.get(r.id)
      if (!f) {
        ftsMissingRows++
        note(`FTS 缺少 id=${r.id}`)
        continue
      }
      if (f.date_taken !== (r.date_taken ?? '')) {
        problems.ftsDateMismatch++
        note(`FTS id=${r.id} date_taken 不一致`)
      }
      if (f.date_compact !== toDateCompact(r.date_taken)) {
        problems.ftsDateCompactMismatch++
        note(`FTS id=${r.id} date_compact 不一致`)
      }
      if (f.search_text !== asciiLower(r.filename ?? '')) {
        problems.ftsSearchTextMismatch++
        note(`FTS id=${r.id} search_text 不一致`)
      }
    }
    for (const f of ftsRows) {
      if (!assetById.has(f.id)) {
        ftsExtraRows++
        note(`FTS 存在无主行 rowid=${f.id}`)
      }
    }
    problems.ftsMissingRows = ftsMissingRows
    problems.ftsExtraRows = ftsExtraRows
  }

  // 月份分组 SQL 校验（照片墙 /api/dates 与搜索月份聚合使用同一表达式）
  let monthCount = 0
  try {
    const months = db
      .prepare(
        `SELECT substr(COALESCE(taken_at_local, date_taken), 1, 7) AS ym, COUNT(*) AS c
         FROM assets GROUP BY ym ORDER BY ym DESC`,
      )
      .all() as { ym: string | null; c: number }[]
    monthCount = months.length
    let sum = 0
    for (const m of months) {
      sum += m.c
      if (!m.ym || !/^\d{4}-\d{2}$/.test(m.ym)) {
        problems.monthGroupMismatch += m.c
        note(`月份聚合出现非法分组: ${String(m.ym)}`)
      }
    }
    if (sum !== totalAssets) {
      problems.monthGroupMismatch += Math.abs(totalAssets - sum)
      note(`月份分组行数和 ${sum} != 资产数 ${totalAssets}`)
    }
  } catch (err) {
    problems.monthGroupMismatch += totalAssets
    note(`月份聚合 SQL 执行失败: ${errMessage(err)}`)
  }

  // 照片墙首页查询校验：SQL 可执行、无 null 排序键、UTC 严格降序
  let firstPageCount = 0
  try {
    const page = db
      .prepare(
        `SELECT id, taken_at_utc, COALESCE(taken_at_utc, date_taken) AS sort_key
         FROM assets WHERE dup_of IS NULL
         ORDER BY COALESCE(taken_at_utc, date_taken) DESC, id DESC LIMIT 100`,
      )
      .all() as { id: number; taken_at_utc: string | null; sort_key: string | null }[]
    firstPageCount = page.length
    let prevKey: string | null = null
    for (const p of page) {
      if (!p.taken_at_utc || !p.sort_key) {
        problems.pageSortMismatch++
        note(`首页排序键为空 id=${p.id}`)
        break
      }
      if (prevKey !== null && p.sort_key > prevKey) {
        problems.pageSortMismatch++
        note(`首页排序非降序 id=${p.id}`)
        break
      }
      prevKey = p.sort_key
    }
  } catch (err) {
    problems.pageSortMismatch++
    note(`首页查询 SQL 执行失败: ${errMessage(err)}`)
  }

  const ok = Object.values(problems).every((n) => n === 0)
  return {
    ok,
    totalAssets,
    problems,
    monthCount,
    firstPageCount,
    samples,
  }
}

/**
 * 回填前自动备份 library.db（VACUUM INTO，生成已合并单文件，WAL 内容也会包含）。
 * 必须在本连接执行任何迁移/写入之前调用。
 */
export function backupLibraryDb(
  db: Database.Database,
  targetPath: string,
): { path: string; bytes: number; rows: number } {
  if (fs.existsSync(targetPath)) throw new Error(`备份目标已存在，拒绝覆盖: ${targetPath}`)
  fs.mkdirSync(path.dirname(targetPath), { recursive: true })
  const escaped = targetPath.replace(/'/g, "''")
  db.exec(`VACUUM INTO '${escaped}'`)
  const check = new Database(targetPath, { readonly: true, fileMustExist: true })
  try {
    const integrity = check.pragma('integrity_check', { simple: true }) as string
    const hasAssets = tableExists(check, 'assets')
    const rows = hasAssets
      ? (check.prepare(`SELECT COUNT(*) AS c FROM assets`).get() as { c: number }).c
      : 0
    const mainRows = tableExists(db, 'assets')
      ? (db.prepare(`SELECT COUNT(*) AS c FROM assets`).get() as { c: number }).c
      : 0
    if (integrity !== 'ok') throw new Error(`备份 integrity_check 失败: ${integrity}`)
    if (rows !== mainRows) throw new Error(`备份行数 ${rows} 与原库 ${mainRows} 不一致`)
    return { path: targetPath, bytes: fs.statSync(targetPath).size, rows }
  } catch (err) {
    try {
      fs.rmSync(targetPath, { force: true })
    } catch {
      // 删除半成品失败不掩盖原始错误
    }
    throw err
  } finally {
    check.close()
  }
}

/**
 * 执行一次回填（dry-run 或 apply）。apply=true 时必须由调用方先完成备份与迁移。
 */
export async function runDateBackfill(
  db: Database.Database,
  options: RunOptions,
): Promise<BackfillReport> {
  const startedAt = new Date().toISOString()
  const probe = options.probe ?? probeAssetDateFromDisk
  const batchSize = Math.max(1, Math.min(500, Math.floor(options.batchSize ?? BACKFILL_BATCH_SIZE)))
  const concurrency = Math.max(1, Math.min(12, Math.floor(options.concurrency ?? BACKFILL_CONCURRENCY)))
  const allRows = options.allRows === true
  const totalBefore = tableExists(db, 'assets')
    ? (db.prepare(`SELECT COUNT(*) AS c FROM assets`).get() as { c: number }).c
    : 0
  const rows = loadBackfillRows(db, allRows)

  const changes: BackfillChange[] = []
  const skippedRows: SkippedRow[] = []
  const bySource: Record<string, number> = {}
  const skippedByStatus: Record<string, number> = {}
  let processed = 0
  let updated = 0
  let unchanged = 0
  let localDateChanged = 0
  let signatureChanged = 0
  let pairedVideoUsed = 0
  let appliedBatches = 0

  for (let offset = 0; offset < rows.length; offset += batchSize) {
    const batchRows = rows.slice(offset, offset + batchSize)
    const outcomes = await mapWithConcurrency(batchRows, concurrency, (row) =>
      probe(row, options.rootDir),
    )
    const batchChanges: BackfillChange[] = []

    for (let i = 0; i < batchRows.length; i++) {
      const row = batchRows[i]
      const outcome = outcomes[i]
      processed++
      if (outcome.signatureChanged) signatureChanged++
      if (outcome.usedPairedVideo) pairedVideoUsed++
      if (outcome.status !== 'ok' || !outcome.resolution) {
        const status = outcome.status === 'ok' ? 'undated' : outcome.status
        skippedByStatus[status] = (skippedByStatus[status] ?? 0) + 1
        skippedRows.push({
          id: row.id,
          filePath: row.file_path,
          status,
          detail: outcome.error,
        })
        continue
      }

      const fresh = outcome.resolution
      let chosen = fresh
      const existing = existingResolutionOf(row)
      if (existing) {
        chosen = mergeDateResolution(existing, fresh, {
          sizeChanged: outcome.signatureChanged === true,
          forceReprobe: true,
        })
      }
      const oldVals = oldValuesOf(row)
      const newVals = newValuesOf(chosen)
      bySource[newVals.dateSource] = (bySource[newVals.dateSource] ?? 0) + 1

      if (sameValues(oldVals, newVals)) {
        unchanged++
        continue
      }
      if ((oldVals.takenAtLocal || row.date_taken || '').slice(0, 10) !== newVals.takenAtLocal.slice(0, 10)) {
        localDateChanged++
      }
      batchChanges.push({
        id: row.id,
        filePath: row.file_path,
        fileName: row.filename,
        old: oldVals,
        new: newVals,
        signatureChanged: outcome.signatureChanged === true,
        usedPairedVideo: outcome.usedPairedVideo === true,
      })
    }

    if (options.apply && batchChanges.length > 0) {
      applyBatch(db, batchChanges)
      appliedBatches++
    }
    updated += batchChanges.length
    changes.push(...batchChanges)
    options.onProgress?.({
      done: processed,
      total: rows.length,
      updated,
      skipped: skippedRows.length,
    })
  }

  const finishedAt = new Date().toISOString()
  let verification: BackfillVerification | null = null
  if (options.apply) {
    const afterCount = (db.prepare(`SELECT COUNT(*) AS c FROM assets`).get() as { c: number }).c
    if (afterCount !== totalBefore) {
      throw new Error(`回填前后资产行数不一致：${totalBefore} → ${afterCount}（中止后续步骤）`)
    }
    verification = verifyLibraryDates(db)
    if (updated > 0) {
      log.info(
        `[date-backfill] 已更新 ${updated} 行（${appliedBatches} 批次），校验${verification.ok ? '通过' : '未通过'}`,
      )
    }
  }

  return {
    libraryRoot: options.rootDir,
    dbPath: '',
    mode: options.apply ? 'apply' : 'dry-run',
    allRows,
    startedAt,
    finishedAt,
    totalAssets: totalBefore,
    targets: rows.length,
    processed,
    updated,
    unchanged,
    skipped: skippedRows.length,
    localDateChanged,
    signatureChanged,
    pairedVideoUsed,
    bySource,
    skippedByStatus,
    skippedRows,
    changes,
    verification,
  }
}