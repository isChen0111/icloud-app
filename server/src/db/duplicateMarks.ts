/**
 * 重复标记的底层状态维护（assets 表 dup_of / 重复评审版本号）
 *
 * 放在 db 层而不是 assets/duplicates.ts：
 *   - scanner/reconcile.ts 的 deleteAssetById 需要清掉指向已删除资产的 dup_of；
 *   - 这是资产删除的不变量，不应该迫使扫描对账反向 import 资产业务模块。
 *
 * 本文件只负责 SQL 与版本号维护，重复候选判定/路由等业务逻辑仍留在 assets/duplicates.ts。
 */
import type Database from 'better-sqlite3'
import { bumpDataVersion } from './dataVersion.js'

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

export function bumpDuplicateReviewRevision(db: Database.Database): number {
  db.exec(`CREATE TABLE IF NOT EXISTS app_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`)
  const info = db
    .prepare(`UPDATE app_meta SET value = CAST(value AS INTEGER) + 1 WHERE key = ?`)
    .run(DUP_REVIEW_REVISION_KEY)
  if (info.changes === 0) {
    db.prepare(`INSERT INTO app_meta (key, value) VALUES (?, '1')`).run(DUP_REVIEW_REVISION_KEY)
  }
  return getDuplicateReviewRevision(db)
}

/** 标记变更后同时推进照片墙数据版本与重复评审版本 */
export function bumpDuplicateState(db: Database.Database): void {
  bumpDataVersion(db)
  bumpDuplicateReviewRevision(db)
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
