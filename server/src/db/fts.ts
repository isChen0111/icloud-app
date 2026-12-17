/**
 * FTS 索引的维护（阶段 2-1 从 db/index.ts 拆出）
 *
 * 为什么这部分不是「迁移」：迁移是「一次性、执行过就记账」，而 FTS 索引是**可重建的派生数据**，
 * 每次启动都要判断「结构版本对不对、行数对不对」，将来 `FTS_SCHEMA_VERSION` 还会继续 bump。
 * 把它塞进迁移表反而要说谎（每次 bump 都得手写一条新迁移）。所以分两类：
 *  - 迁移：改表结构 / 改存量数据的语义（见 libraryMigrations.ts）
 *  - 核对：重建或补齐派生索引（这里）
 *
 * 顺序要求：必须排在迁移**之后**——迁移会调整日期列（v3 统一过旧 date_taken，
 * v10 移除了它并用 taken_at_local / taken_at_utc 作为唯一日期源），
 * FTS 里的 date_local / date_compact 必须按最新主表重建。
 */
import type Database from 'better-sqlite3'
import { FTS_SCHEMA_VERSION } from './schema.js'
import { toDateCompact } from '../utils/date.js'
import { createLogger } from '../core/logger.js'

const log = createLogger('db')

/**
 * 全量回填 FTS 索引（R-26）：date_compact 统一由 toDateCompact() 生成。
 *
 * 原实现用 SQL 四次 replace 依次去掉 - : . T → "20240913084028"，
 * 而扫描入库用 `replace(/[^0-9a-zA-Z]/g, '')` 保留 T → "20240913T084028"，
 * 同一资产因此有两种索引表示（搜 "20240913T0840" 只命中前者、搜 "202409130840" 只命中后者）。
 * 现在两条路径共用同一个工具函数；万级行在 JS 里算一次是毫秒级，
 * 且回填只在「结构版本不符」或「行数不符」时发生，不影响常规启动。
 */
export function backfillFts(db: Database.Database): number {
  const rows = db.prepare(`SELECT id, filename, taken_at_local FROM assets`).all() as {
    id: number
    filename: string
    taken_at_local: string
  }[]
  const insert = db.prepare(
    `INSERT INTO assets_fts(rowid, search_text, date_local, date_compact) VALUES (?, lower(?), ?, ?)`,
  )
  for (const row of rows) {
    insert.run(row.id, row.filename, row.taken_at_local, toDateCompact(row.taken_at_local))
  }
  return rows.length
}

/**
 * 启动时核对 FTS 索引：结构版本不符 → DROP+CREATE 全量重建；版本对但行数不符 → 只回填。
 *
 * 为什么用 `PRAGMA user_version` 存 FTS 结构版本：迁移账本记的是「执行过哪几条迁移」，
 * 而 FTS 的结构版本是「当前用的是第几套列定义」，两者不是一回事（见文件头注释）。
 */
export function reconcileFts(db: Database.Database): void {
  const ftsCount = (db.prepare(`SELECT count(*) AS c FROM assets_fts`).get() as { c: number }).c
  const assetCount = (db.prepare(`SELECT count(*) AS c FROM assets`).get() as { c: number }).c
  const ftsVersion = db.pragma('user_version', { simple: true }) as number

  if (ftsVersion !== FTS_SCHEMA_VERSION) {
    // 结构重建：DROP + CREATE（schema.ts 用 IF NOT EXISTS，此处先 DROP 强制重建）
    db.transaction(() => {
      db.exec(`DROP TABLE IF EXISTS assets_fts`)
      db.exec(
        `CREATE VIRTUAL TABLE assets_fts USING fts5(
           search_text,
           date_local,
           date_compact,
           tokenize = 'trigram'
         )`,
      )
      backfillFts(db)
      db.pragma(`user_version = ${FTS_SCHEMA_VERSION}`)
    })()
    log.info(`[db] FTS 表结构 v${FTS_SCHEMA_VERSION} 已重建：${assetCount} 行`)
    return
  }

  if (ftsCount !== assetCount) {
    // 结构已是最新：行数不一致只回填（万级行毫秒级）
    db.transaction(() => {
      db.exec(`DELETE FROM assets_fts`)
      backfillFts(db)
    })()
    log.info(`[db] FTS 索引已回填：${assetCount} 行`)
  }
}
