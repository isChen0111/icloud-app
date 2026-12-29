/**
 * 测试专用：把 SQLite schema 转成可比较的结构快照。
 *
 * 不比较 `sqlite_master.sql` 原文：同一结构经过历史迁移（逐条 ALTER/重建）与
 * 新基线（一条 CREATE IF NOT EXISTS）后，SQL 文本的空格、引号、IF NOT EXISTS
 * 本来就可能不同，那不是 schema 漂移。这里只比较真正影响读写与约束的结构事实：
 * 表/索引/触发器/视图清单、列顺序与类型/非空/默认值/主键、外键、索引唯一性/
 * 部分索引标记/索引列与排序。
 */
import type Database from 'better-sqlite3'

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`
}

function stableSort(rows: unknown[]): unknown[] {
  return rows
    .map((row) => JSON.stringify(row))
    .sort()
    .map((row) => JSON.parse(row) as unknown)
}

export function schemaSnapshot(db: Database.Database): unknown {
  const objects = db
    .prepare(
      `SELECT type, name, tbl_name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name`,
    )
    .all() as { type: string; name: string; tbl_name: string }[]

  const tables = objects
    .filter((obj) => obj.type === 'table')
    .map((obj) => {
      const ident = quoteIdent(obj.name)
      const columns = (
        db.prepare(`PRAGMA table_xinfo(${ident})`).all() as {
          cid: number
          name: string
          type: string
          notnull: number
          dflt_value: string | null
          pk: number
          hidden: number
        }[]
      )
        .sort((a, b) => a.cid - b.cid)
        .map((c) => ({
          name: c.name,
          type: c.type,
          notnull: c.notnull,
          dflt: c.dflt_value,
          pk: c.pk,
          hidden: c.hidden,
        }))

      const foreignKeys = stableSort(db.prepare(`PRAGMA foreign_key_list(${ident})`).all() as unknown[])

      const indexes = (
        db.prepare(`PRAGMA index_list(${ident})`).all() as {
          name: string
          unique: number
          origin: string
          partial: number
        }[]
      )
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((idx) => ({
          name: idx.name,
          unique: idx.unique,
          origin: idx.origin,
          partial: idx.partial,
          columns: (
            db.prepare(`PRAGMA index_xinfo(${quoteIdent(idx.name)})`).all() as {
              seqno: number
              cid: number
              name: string | null
              desc: number
              coll: string
              key: number
            }[]
          )
            .sort((a, b) => a.seqno - b.seqno)
            .map((col) => ({
              seqno: col.seqno,
              cid: col.cid,
              name: col.name,
              desc: col.desc,
              coll: col.coll,
              key: col.key,
            })),
        }))

      return { kind: obj.type, name: obj.name, columns, foreignKeys, indexes }
    })

  const otherObjects = objects
    .filter((obj) => obj.type !== 'table')
    .map((obj) => ({ kind: obj.type, name: obj.name, table: obj.tbl_name }))

  return {
    userVersion: Number(db.pragma('user_version', { simple: true })),
    tables,
    otherObjects,
  }
}
