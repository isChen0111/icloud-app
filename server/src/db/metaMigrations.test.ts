/**
 * 注册表（meta.db）迁移测试（阶段 2-1）
 *
 * meta.db 只有一张 libraries 表，但它决定「所有库还在不在」：
 * 这条迁移把列补错/回填错，用户会看到库凭空消失或配置变默认值。
 * 所以除了全新库，还必须造一个**真正缺列**的老注册表来验补列与默认值。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { META_MIGRATIONS, initializeMetaDb } from './metaMigrations.js'
import { currentSchemaVersion } from './migrations/runner.js'
import { closeMetaDb, getMetaDb, listLibraries } from './libraries.js'
import { config } from '../config.js'

function columnsOf(db: Database.Database, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((row) => row.name)
}

/** 改造前的 libraries 表：没有 until_found / recent_limit / detail_cache_days */
const LEGACY_SQL = `
  CREATE TABLE libraries (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    name          TEXT UNIQUE NOT NULL,
    library_root  TEXT NOT NULL,
    cache_dir     TEXT NOT NULL,
    cookie_dir    TEXT NOT NULL,
    account       TEXT,
    auth_status   TEXT NOT NULL DEFAULT 'none',
    last_sync_at  TEXT,
    created_at    TEXT NOT NULL,
    active        INTEGER NOT NULL DEFAULT 0
  );
`

test('新建 meta.db：建出完整 libraries 表并记账', () => {
  const db = new Database(':memory:')
  try {
    const report = initializeMetaDb(db)
    assert.deepEqual(report, { from: 0, to: 1, applied: [1] })
    const columns = columnsOf(db, 'libraries')
    for (const name of ['until_found', 'recent_limit', 'detail_cache_days']) {
      assert.ok(columns.includes(name), `libraries 应有列 ${name}`)
    }
    assert.equal(currentSchemaVersion(db), META_MIGRATIONS.length)
  } finally {
    db.close()
  }
})

test('老 meta.db：补三列，存量行取默认值（20 / 0 / DETAIL_CACHE_DAYS）', () => {
  const db = new Database(':memory:')
  try {
    db.exec(LEGACY_SQL)
    db.prepare(
      `INSERT INTO libraries (id, name, library_root, cache_dir, cookie_dir, created_at, active)
       VALUES (1, '旧库', '/p', '/c', '/c/cookies', '2026-01-01T00:00:00.000Z', 1)`,
    ).run()
    assert.ok(!columnsOf(db, 'libraries').includes('until_found'), '前置：老表确实缺列')

    initializeMetaDb(db)

    const row = db.prepare(`SELECT until_found, recent_limit, detail_cache_days FROM libraries WHERE id = 1`).get() as {
      until_found: number
      recent_limit: number
      detail_cache_days: number
    }
    assert.equal(row.until_found, 20)
    assert.equal(row.recent_limit, 0)
    assert.ok(row.detail_cache_days >= 0, '保留期默认值应来自 DETAIL_CACHE_DAYS（或缺省 90）')

    // 幂等：再跑一次什么都不发生
    assert.deepEqual(initializeMetaDb(db).applied, [])
  } finally {
    db.close()
  }
})

test('getMetaDb 接线：临时目录里的真实 meta.db 走同一条迁移并可正常读写', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meta-mig-'))
  const original = config.metaDbPath
  config.metaDbPath = path.join(dir, 'meta.db')
  closeMetaDb()
  try {
    const meta = getMetaDb()
    assert.equal(currentSchemaVersion(meta), META_MIGRATIONS.length)
    meta
      .prepare(
        `INSERT INTO libraries (id, name, library_root, cache_dir, cookie_dir, created_at, active)
         VALUES (1, '库A', '/a/p', '/a/c', '/a/c/cookies', '2026-12-13T00:00:00.000Z', 1)`,
      )
      .run()
    const rows = listLibraries()
    assert.equal(rows.length, 1)
    assert.equal(rows[0].until_found, 20, '新建库的同步参数应取建表默认值')
    assert.equal(rows[0].detail_cache_days, 90, '未设 DETAIL_CACHE_DAYS 时默认 90 天')
  } finally {
    closeMetaDb()
    config.metaDbPath = original
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      // Windows 上偶发占用，交给系统清理
    }
  }
})
