/**
 * 补绑 iCloud 之后的重复检测（3.5-15，设计见《4.6 补绑 iCloud：难点在「重复」》）
 *
 * 问题：`assets` 的唯一键是 `file_path`，不是内容。纯本地库里的照片是
 * `import/IMG_1234.HEIC`，补绑 iCloud 之后同步下来的是 `icloud/2025/02/17/IMG_1234.HEIC`
 * —— 路径不同就是两条记录，照片墙上同一张照片出现两次。`icloudpd` 的跳过逻辑只看
 * 目标目录，看不见 `import/`，所以这件事只能由我们自己比对。
 *
 * 三条硬约束（全部来自 4.6，别改）：
 *   1. **只标记，不删文件**。`dup_of` 只影响展示（照片墙/计数/搜索默认排除），
 *      文件仍在磁盘上，解除标记即恢复。误判的代价是少看一眼，误删的代价是照片没了。
 *   2. **判据分两档**：实况照片用 `content_identifier`（Apple 的 UUID，两侧相同即同一张，
 *      跨目录、抗改名）；其余退化为 `filename + taken_at_local` 近似。
 *      宁可漏判（多一条记录），不要误判（可能删了照片）。
 *   3. **只比 icloud ↔ import 两侧**。同一侧不会出现「同一张照片两个路径」——
 *      扫描以 `file_path` 为唯一键，重复导入会被覆盖而不是新增。
 *
 * 判据不决定谁留谁：两个方向都允许标记（用户可以选「留导入那份、隐藏云端那份」）。
 * 但**不允许链式**（A 指向 B，B 又指向 C），否则「隐藏」的传递语义会变得不可解释。
 */
import type Database from 'better-sqlite3'
import path from 'node:path'
import { bumpDataVersion, getDataVersion } from '../db/dataVersion.js'

/** 重复评审缓存专用版本：与 dataVersion 分开记录，未来 duplicate 写操作若不再影响照片墙，缓存仍能失效 */
export const DUP_REVIEW_REVISION_KEY = 'dup_review_revision'

/** 读取重复标记版本（旧库/表不存在时视为 0） */
export function getDuplicateReviewRevision(db: Database.Database): number {
  try {
    const row = db.prepare(`SELECT value FROM app_meta WHERE key = ?`).get(DUP_REVIEW_REVISION_KEY) as
      { value: string } | undefined
    const version = row ? Number.parseInt(row.value, 10) : 0
    return Number.isFinite(version) && version >= 0 ? version : 0
  } catch {
    return 0
  }
}

function bumpDuplicateReviewRevision(db: Database.Database): number {
  db.exec(`CREATE TABLE IF NOT EXISTS app_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`)
  const info = db
    .prepare(`UPDATE app_meta SET value = CAST(value AS INTEGER) + 1 WHERE key = ?`)
    .run(DUP_REVIEW_REVISION_KEY)
  if (info.changes === 0) {
    db.prepare(`INSERT INTO app_meta (key, value) VALUES (?, '1')`).run(DUP_REVIEW_REVISION_KEY)
  }
  return getDuplicateReviewRevision(db)
}

/** 一条重复候选 */
export interface DuplicatePair {
  /** 被标为重复的那条（默认从照片墙隐藏） */
  dupId: number
  /** 保留展示的那条 */
  keepId: number
  filename: string
  dateTaken: string
  /** cid = 实况 UUID 精确命中；filename-date = 文件名 + 拍摄时间近似；manual = 已确认但两者都对不上（用户手工标的） */
  match: 'cid' | 'filename-date' | 'manual'
  dupPath: string
  keepPath: string
  dupSize: number | null
  keepSize: number | null
  /**
   * 两侧各自的来源。前端据此决定「删除副本」能不能点：
   * 删 import 侧只动本地文件；删 icloud 侧要连云端原片一起删（走照片墙那条有
   * 三键复核与二次勾选的路径），不能在这里给一个按钮顺便做到。
   */
  dupSource: 'icloud' | 'import'
  keepSource: 'icloud' | 'import'
}

export interface DuplicateReview {
  /** 待确认（dup_of 为空、且没被判断为「不是重复」） */
  items: DuplicatePair[]
  /** 已确认（dup_of 非空），供撤销 */
  resolved: DuplicatePair[]
  /** 用户已判断「不是重复」的一对，供「重新检查」 */
  ignored: DuplicatePair[]
}

/** 标记失败的三种可预期原因；路由据此翻状态码 */
export class DuplicateMarkError extends Error {
  constructor(
    message: string,
    readonly code: 'NOT_FOUND' | 'BAD_TARGET' | 'CHAIN',
  ) {
    super(message)
    this.name = 'DuplicateMarkError'
  }
}

/**
 * 实况照片的精确判据：UUID 相同即同一张。
 * 两侧都要求 `type = 'live'`：这个 UUID 只写在实况静止帧与配对视频里，
 * 普通照片即便有同名标签也不是同一套语义。
 */
const CID_SQL = `
  SELECT i.id AS dupId, c.id AS keepId, i.filename AS filename, i.taken_at_local AS dateTaken,
         i.file_path AS dupPath, c.file_path AS keepPath,
         i.file_size AS dupSize, c.file_size AS keepSize,
         i.source AS dupSource, c.source AS keepSource
  FROM assets i
  JOIN assets c ON c.content_identifier = i.content_identifier
  WHERE i.source = 'import' AND c.source = 'icloud'
    AND i.type = 'live' AND c.type = 'live'
    AND i.content_identifier IS NOT NULL
    AND i.dup_of IS NULL AND c.dup_of IS NULL
    AND i.dup_ignored = 0
`

/**
 * 近似判据：文件名 + 拍摄时间。
 *
 * 为什么不加 size：重合的文件大小反而是最强的「同一张」证据，但两边任何一侧被
 * 重新编码过（导出/压缩）size 就不同，加了会把真实重复全漏掉；而不加 size 的误判
 * 后果只是「两条都被列出来让用户点一下」，这与约束 2 的取舍一致。
 */
const NAME_DATE_SQL = `
  SELECT i.id AS dupId, c.id AS keepId, i.filename AS filename, i.taken_at_local AS dateTaken,
         i.file_path AS dupPath, c.file_path AS keepPath,
         i.file_size AS dupSize, c.file_size AS keepSize,
         i.source AS dupSource, c.source AS keepSource
  FROM assets i
  JOIN assets c ON c.filename = i.filename AND c.taken_at_local = i.taken_at_local
  WHERE i.source = 'import' AND c.source = 'icloud'
    AND i.dup_of IS NULL AND c.dup_of IS NULL
    AND i.dup_ignored = 0
`

/** 已忽略的候选：判据同上，只是那一对已被判断为「不是重复」 */
const IGNORED_SQL = `
  SELECT i.id AS dupId, c.id AS keepId, i.filename AS filename, i.taken_at_local AS dateTaken,
         i.file_path AS dupPath, c.file_path AS keepPath,
         i.file_size AS dupSize, c.file_size AS keepSize,
         i.source AS dupSource, c.source AS keepSource,
         CASE
           WHEN i.content_identifier IS NOT NULL AND i.content_identifier = c.content_identifier THEN 'cid'
           ELSE 'filename-date'
         END AS match
  FROM assets i
  JOIN assets c
    ON (c.content_identifier = i.content_identifier AND i.type = 'live' AND c.type = 'live')
    OR (c.filename = i.filename AND c.taken_at_local = i.taken_at_local)
  WHERE i.source = 'import' AND c.source = 'icloud'
    AND i.dup_ignored = 1
`

const RESOLVED_SQL = `
  SELECT d.id AS dupId, k.id AS keepId, d.filename AS filename, d.taken_at_local AS dateTaken,
         d.file_path AS dupPath, k.file_path AS keepPath,
         d.file_size AS dupSize, k.file_size AS keepSize,
         d.source AS dupSource, k.source AS keepSource,
         CASE
           WHEN d.content_identifier IS NOT NULL AND d.content_identifier = k.content_identifier THEN 'cid'
           WHEN d.filename = k.filename AND d.taken_at_local = k.taken_at_local THEN 'filename-date'
           ELSE 'manual'
         END AS match
  FROM assets d
  JOIN assets k ON k.id = d.dup_of
  ORDER BY d.taken_at_local DESC, d.id DESC
`

/** 待确认列表：精确判据优先，同一 dupId 只出现一次（先到先得 = cid 档赢了） */
export function findSuspectedDuplicates(db: Database.Database): DuplicatePair[] {
  const byDupId = new Map<number, DuplicatePair>()
  for (const row of db.prepare(CID_SQL).all() as DuplicatePair[]) {
    byDupId.set(row.dupId, { ...row, match: 'cid' })
  }
  for (const row of db.prepare(NAME_DATE_SQL).all() as DuplicatePair[]) {
    if (byDupId.has(row.dupId)) continue
    byDupId.set(row.dupId, { ...row, match: 'filename-date' })
  }
  return [...byDupId.values()].sort((a, b) => {
    // 与照片墙同一口径：新照片在前
    if (a.dateTaken !== b.dateTaken) return a.dateTaken < b.dateTaken ? 1 : -1
    return b.dupId - a.dupId
  })
}

export function listResolvedDuplicates(db: Database.Database): DuplicatePair[] {
  return db.prepare(RESOLVED_SQL).all() as DuplicatePair[]
}

/**
 * 用户判断过「不是重复」的那些对。
 *
 * 不额外存 keepId：忽略动作只落在 import 侧那一行的 dup_ignored 上，
 * 展示时按同一套判据再连一次即可。代价是重复扫描一遍索引，
 * 换来的是「忽略」与「确认重复」两件事在数据上互不牵连。
 */
export function listIgnoredDuplicates(db: Database.Database): DuplicatePair[] {
  const seen = new Set<number>()
  const out: DuplicatePair[] = []
  for (const row of db.prepare(IGNORED_SQL).all() as DuplicatePair[]) {
    if (seen.has(row.dupId)) continue
    seen.add(row.dupId)
    out.push(row)
  }
  return out.sort((a, b) => {
    if (a.dateTaken !== b.dateTaken) return a.dateTaken < b.dateTaken ? 1 : -1
    return b.dupId - a.dupId
  })
}

export function reviewDuplicates(db: Database.Database): DuplicateReview {
  return {
    items: findSuspectedDuplicates(db),
    resolved: listResolvedDuplicates(db),
    ignored: listIgnoredDuplicates(db),
  }
}

interface ReviewCacheEntry {
  dataVersion: number
  dupRevision: number
  review: DuplicateReview
}

/** 每个库只保留最近一份评审结果（key 为库数据库路径，限额天然等于库数量） */
const reviewCache = new Map<string, ReviewCacheEntry>()

function dbPathKey(db: Database.Database): string | null {
  const name = db.name
  if (!name || name === ':memory:') return null
  const resolved = path.resolve(name)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/**
 * 带缓存的重复评审：数据版本与重复标记版本都没变时直接复用上一次结果。
 *
 * 这是全库自连接（import × icloud 按文件名/时间、实况 UUID 匹配）的昂贵查询，
 * 但顶栏提示、设置页卡片、重复弹窗都在看同一份库数据；缓存后一次扫描收尾只会算一遍，
 * 扫描开始/进行中与各页面分别打开都不再重复计算。写操作全部会刷新两个版本号，
 * 因此不存在读到旧列表的窗口。
 */
export function reviewDuplicatesCached(db: Database.Database): DuplicateReview {
  const key = dbPathKey(db)
  if (!key) return reviewDuplicates(db)
  const dataVersion = getDataVersion(db)
  const dupRevision = getDuplicateReviewRevision(db)
  const hit = reviewCache.get(key)
  if (hit && hit.dataVersion === dataVersion && hit.dupRevision === dupRevision) return hit.review
  const review = reviewDuplicates(db)
  reviewCache.set(key, { dataVersion, dupRevision, review })
  return review
}

/** 删除/重建库时清掉对应缓存；不传路径则清空全部（测试隔离） */
export function clearDuplicateReviewCache(dbPath?: string): void {
  if (dbPath === undefined) {
    reviewCache.clear()
    return
  }
  const resolved = path.resolve(dbPath)
  reviewCache.delete(process.platform === 'win32' ? resolved.toLowerCase() : resolved)
}

function bumpDuplicateState(db: Database.Database): void {
  bumpDataVersion(db)
  bumpDuplicateReviewRevision(db)
}

/**
 * 把 `id` 标为 `keepId` 的重复项。
 *
 * 只动 dup_of 一列；不碰文件、不碰缩略图、不碰 FTS（搜索过滤在查询期做，见 routes/search.ts，
 * 这样撤销时不需要重建索引）。链路校验拒绝「保留项自己也是重复」，
 * 否则「隐藏」会变成需要递归才能解释的关系。
 */
export function markDuplicate(db: Database.Database, id: number, keepId: number): void {
  if (id === keepId) throw new DuplicateMarkError('不能把一条资产标成它自己的重复项', 'BAD_TARGET')

  const dup = db.prepare(`SELECT id FROM assets WHERE id = ?`).get(id) as { id: number } | undefined
  if (!dup) throw new DuplicateMarkError(`资产 ${id} 不存在`, 'NOT_FOUND')

  const keep = db.prepare(`SELECT id, dup_of FROM assets WHERE id = ?`).get(keepId) as
    { id: number; dup_of: number | null } | undefined
  if (!keep) throw new DuplicateMarkError(`保留项 ${keepId} 不存在`, 'NOT_FOUND')
  if (keep.dup_of !== null) {
    throw new DuplicateMarkError('保留项本身已被标记为重复，请先解除那一条的标记', 'CHAIN')
  }

  db.prepare(`UPDATE assets SET dup_of = ? WHERE id = ?`).run(keepId, id)
  bumpDuplicateState(db)
}

/** 解除标记（照片墙立刻恢复显示）。返回是否真的改动了行 */
export function unmarkDuplicate(db: Database.Database, id: number): boolean {
  const info = db.prepare(`UPDATE assets SET dup_of = NULL WHERE id = ?`).run(id)
  if (info.changes > 0) bumpDuplicateState(db)
  return info.changes > 0
}

/**
 * 「不是重复」：把这一对记为已判断，不再列出来。
 * 只写 dup_ignored，不动 dup_of —— 「确认不重复」与「确认重复」是两件事，
 * 混在一列里就没法表达「已看过、保持原样」。
 */
export function ignoreDuplicate(db: Database.Database, id: number): void {
  const row = db.prepare(`SELECT id FROM assets WHERE id = ?`).get(id) as { id: number } | undefined
  if (!row) throw new DuplicateMarkError(`资产 ${id} 不存在`, 'NOT_FOUND')
  db.prepare(`UPDATE assets SET dup_ignored = 1 WHERE id = ?`).run(id)
  bumpDuplicateState(db)
}

/** 取消「不是重复」的判断（重新列回待确认）。返回是否真的改动了行 */
export function unignoreDuplicate(db: Database.Database, id: number): boolean {
  const info = db.prepare(`UPDATE assets SET dup_ignored = 0 WHERE id = ?`).run(id)
  if (info.changes > 0) bumpDuplicateState(db)
  return info.changes > 0
}

/**
 * 删除资产前清掉指向它的标记（避免 dup_of 指向已不存在的行）。
 * 在删除流程里调用；返回被清掉的行数。
 */
export function clearMarksPointingTo(db: Database.Database, ids: number[]): number {
  if (ids.length === 0) return 0
  const placeholders = ids.map(() => '?').join(', ')
  const info = db.prepare(`UPDATE assets SET dup_of = NULL WHERE dup_of IN (${placeholders})`).run(...ids)
  if (info.changes > 0) bumpDuplicateState(db)
  return info.changes
}
