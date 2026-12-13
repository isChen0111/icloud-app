/**
 * 列级辅助（阶段 2-1）
 *
 * 老库升级时「表已存在但缺列」是常态：`CREATE TABLE IF NOT EXISTS` 对已存在的表
 * 什么都不做，新增列只能靠 ALTER。SQLite 的 ALTER 不支持 `ADD COLUMN IF NOT EXISTS`，
 * 所以只能先查 `PRAGMA table_info` 再决定要不要加。
 *
 * 抽成两个函数的目的是让迁移脚本读起来是「给 assets 补这几列」，而不是每处都抄一遍
 * `PRAGMA table_info` + Set 构造 + 条件 exec。
 */
import type Database from 'better-sqlite3'

/** 表里现有哪些列；表不存在时返回空集合（调用方需自己保证顺序） */
export function tableColumns(db: Database.Database, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]
  return new Set(rows.map((row) => row.name))
}

/**
 * 缺列才加，返回是否真的执行了 ALTER。
 *
 * @param ddl 列定义（不含 `ADD COLUMN`），如 `source TEXT`
 */
export function addColumnIfMissing(
  db: Database.Database,
  table: string,
  column: string,
  ddl: string,
): boolean {
  if (tableColumns(db, table).has(column)) return false
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`)
  return true
}
