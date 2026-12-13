/**
 * 应用级注册表（meta.db）的版本化迁移（阶段 2-1）
 *
 * meta.db 很小（几十 KB、几十行），但它是「所有库的目录」：库没了这条记录，
 * 照片还在磁盘上却再也找不回来。所以这里的迁移同样走版本账本，而不是
 * 「打开时看看列在不在」——后者一旦漏判，用户看到的就是「库凭空消失」。
 *
 * 与 library.db 分开两套迁移：两个库的生命周期、备份策略、出错影响面都不一样。
 */
import type Database from 'better-sqlite3'
import { config } from '../config.js'
import { addColumnIfMissing } from './migrations/columns.js'
import { runMigrations, type Migration, type MigrationReport } from './migrations/runner.js'

/**
 * 新库的 `detail_cache_days` 初始值：取环境变量 `DETAIL_CACHE_DAYS`（默认 90）。
 *
 * 抽成常量是为了让「建表默认值」和「补列默认值」用同一个数：ALTER TABLE ADD COLUMN
 * 的 DEFAULT 只能是字面量，没法在 SQL 里读 JS 变量。0 是合法值（永不自动清理）。
 */
export const DETAIL_CACHE_DAYS_DEFAULT = Number.isFinite(config.detailCacheDays)
  ? Math.max(0, Math.floor(config.detailCacheDays))
  : 90

/**
 * v1 baseline：建注册表 + 老库补列。
 *
 * `CREATE TABLE IF NOT EXISTS` 对已存在的表什么都不做，所以老库新增的三列
 * 只能靠 ALTER 补；新库在建表时就已包含，ADD COLUMN 分支自然不会执行。
 */
function baseline(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS libraries (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      name          TEXT UNIQUE NOT NULL,
      library_root  TEXT NOT NULL,
      cache_dir     TEXT NOT NULL,
      cookie_dir    TEXT NOT NULL,
      account       TEXT,
      auth_status   TEXT NOT NULL DEFAULT 'none',
      last_sync_at  TEXT,
      created_at    TEXT NOT NULL,
      active        INTEGER NOT NULL DEFAULT 0,
      until_found   INTEGER NOT NULL DEFAULT 20,
      recent_limit  INTEGER NOT NULL DEFAULT 0,
      detail_cache_days INTEGER NOT NULL DEFAULT 90
    );
  `)
  addColumnIfMissing(db, 'libraries', 'until_found', 'until_found INTEGER NOT NULL DEFAULT 20')
  addColumnIfMissing(db, 'libraries', 'recent_limit', 'recent_limit INTEGER NOT NULL DEFAULT 0')
  // 详情大图缓存的保留期（天，0 = 永不自动清理）。
  // 默认值取建表那一刻的 config.detailCacheDays（可由 DETAIL_CACHE_DAYS 覆盖），
  // 之后以列值为准：环境变量只管「新库的初始值」，不再决定运行期行为。
  addColumnIfMissing(
    db,
    'libraries',
    'detail_cache_days',
    `detail_cache_days INTEGER NOT NULL DEFAULT ${DETAIL_CACHE_DAYS_DEFAULT}`,
  )
}

export const META_MIGRATIONS: Migration[] = [{ version: 1, name: 'baseline', up: baseline }]

/** 打开 meta.db 时初始化 schema */
export function initializeMetaDb(db: Database.Database): MigrationReport {
  return runMigrations(db, META_MIGRATIONS, 'meta.db')
}
