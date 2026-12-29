/**
 * 注册表（meta.db）迁移测试（基线折叠后）
 *
 * 当前正式路径：全新库与 v11/v12/v13 旧库都经 v14 基线收敛到同一最终结构。
 * 低版本旧库与无账本远古库必须明确拒绝，不能被当成全新库静默建表。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import {
  META_BASELINE_VERSION,
  META_MIGRATIONS,
  META_MIN_COMPATIBLE_VERSION,
  initializeMetaDb,
} from './metaMigrations.js'
import { UnsupportedSchemaVersionError, currentSchemaVersion, runMigrations } from './migrations/runner.js'
import { closeMetaDb, getMetaDb, listLibraries } from './libraries.js'
import { schemaSnapshot } from '../test-utils/schemaSnapshot.js'
import { config } from '../config.js'

function columnsOf(db: Database.Database, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((row) => row.name)
}

function tablesOf(db: Database.Database): string[] {
  return (db.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all() as { name: string }[]).map(
    (r) => r.name,
  )
}

/** 改造前的 libraries 表：没有账本表、没有后续新增列 */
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

function seedMetaData(db: Database.Database, version: number): void {
  db.prepare(
    `INSERT INTO users (id, username, nickname, password_hash, is_super, created_at, password_is_default)
     VALUES (1, 'owner', '老王', 'hash', 1, '2026-01-01T00:00:00.000Z', 0)`,
  ).run()
  db.prepare(
    `INSERT INTO libraries
       (id, name, library_root, cache_dir, cookie_dir, account, auth_status, last_sync_at, created_at,
        until_found, recent_limit, detail_cache_days, owner_user_id)
     VALUES (7, '老库', '/p', '/c', '/c/k', 'me@example.com', 'authed', '2026-01-02T00:00:00.000Z',
       '2026-01-01T00:00:00.000Z', 15, 30, 45, 1)`,
  ).run()
  db.prepare(
    `INSERT INTO sessions (token_hash, user_id, created_at, last_seen_at, expires_at)
     VALUES ('h1', 1, 'x', 'x', '2099-01-01T00:00:00.000Z')`,
  ).run()
  db.prepare(
    `INSERT INTO audit_log (at, user_id, username, library_id, library_name, action, method, path, status)
     VALUES ('x', 1, 'owner', 7, '老库', 'test', 'GET', '/api/test', 200)`,
  ).run()
  db.prepare(`INSERT INTO app_settings (key, value) VALUES ('performance_preset', 'conservative')`).run()
  if (version >= 13) {
    db.prepare(
      `INSERT INTO sync_runtime (library_id, status, pid, kind, started_at, updated_at)
       VALUES (7, 'interrupted', 1234, 'full', 'x', 'x')`,
    ).run()
  }
}

function assertSeededDataPreserved(db: Database.Database, expectSyncRuntime: boolean): void {
  const user = db
    .prepare(`SELECT username, nickname, is_super, password_is_default FROM users WHERE id = 1`)
    .get() as Record<string, unknown>
  assert.deepEqual(user, { username: 'owner', nickname: '老王', is_super: 1, password_is_default: 0 })
  const row = db.prepare(`SELECT * FROM libraries WHERE id = 7`).get() as Record<string, unknown>
  assert.equal(row.id, 7, 'id 必须原样保留：lib<id> 目录名由它派生')
  assert.equal(row.name, '老库')
  assert.equal(row.account, 'me@example.com')
  assert.equal(row.until_found, 15)
  assert.equal(row.recent_limit, 30)
  assert.equal(row.detail_cache_days, 45)
  assert.equal(row.owner_user_id, 1)
  assert.equal((db.prepare(`SELECT count(*) AS c FROM sessions`).get() as { c: number }).c, 1)
  assert.equal((db.prepare(`SELECT count(*) AS c FROM audit_log`).get() as { c: number }).c, 1)
  assert.equal(
    (db.prepare(`SELECT value FROM app_settings WHERE key = 'performance_preset'`).get() as { value: string })
      .value,
    'conservative',
  )
  assert.equal(
    (db.prepare(`SELECT count(*) AS c FROM sync_runtime`).get() as { c: number }).c,
    expectSyncRuntime ? 1 : 0,
  )
}

test('新建 meta.db：只执行 v14 基线一次，表/列/索引/账本齐全', () => {
  const db = new Database(':memory:')
  try {
    const report = initializeMetaDb(db)
    assert.deepEqual(report, { from: 0, to: META_BASELINE_VERSION, applied: [14] })
    assert.deepEqual(
      db.prepare(`SELECT version, name FROM schema_migrations ORDER BY version`).all(),
      [{ version: 14, name: 'baseline-v14' }],
      '全新库账本只记一行基线，不再重放 v1~v13',
    )

    const columns = columnsOf(db, 'libraries')
    for (const name of [
      'until_found',
      'recent_limit',
      'detail_cache_days',
      'owner_user_id',
      'pause_watcher_during_transfer',
    ]) {
      if (name === 'pause_watcher_during_transfer') {
        assert.ok(!columns.includes(name), '最终基线不应带已删除的 pause_watcher_during_transfer 列')
      } else {
        assert.ok(columns.includes(name), `libraries 应有列 ${name}`)
      }
    }
    assert.deepEqual(columnsOf(db, 'users'), [
      'id',
      'username',
      'nickname',
      'password_hash',
      'created_at',
      'last_login_at',
      'is_super',
      'password_is_default',
    ])
    const tables = tablesOf(db)
    for (const name of ['users', 'libraries', 'sessions', 'audit_log', 'app_settings', 'sync_runtime']) {
      assert.ok(tables.includes(name), `应建出 ${name} 表`)
    }
    assert.ok(!tables.includes('library_members'), 'library_members 早已删除')
    assert.equal(currentSchemaVersion(db), META_BASELINE_VERSION)
    assert.deepEqual(initializeMetaDb(db).applied, [], '幂等：第二次初始化不执行任何迁移')
  } finally {
    db.close()
  }
})

test('v14 基线约束生效：唯一超管、单会话、owner 必填、sync_runtime 状态检查', () => {
  const db = new Database(':memory:')
  try {
    initializeMetaDb(db)
    db.prepare(`INSERT INTO users (id, username, is_super, created_at) VALUES (1, 'a', 1, 'x')`).run()
    assert.throws(
      () => db.prepare(`INSERT INTO users (username, is_super, created_at) VALUES ('b', 1, 'x')`).run(),
      /UNIQUE/,
    )
    db.prepare(`INSERT INTO users (id, username, is_super, created_at) VALUES (2, 'c', 0, 'x')`).run()
    db.prepare(
      `INSERT INTO sessions (token_hash, user_id, created_at, last_seen_at, expires_at)
       VALUES ('h1', 2, 'x', 'x', '2099-01-01T00:00:00.000Z')`,
    ).run()
    assert.throws(
      () =>
        db
          .prepare(
            `INSERT INTO sessions (token_hash, user_id, created_at, last_seen_at, expires_at)
             VALUES ('h2', 2, 'x', 'x', '2099-01-01T00:00:00.000Z')`,
          )
          .run(),
      /UNIQUE/,
    )
    assert.throws(
      () =>
        db
          .prepare(
            `INSERT INTO libraries (name, library_root, cache_dir, cookie_dir, created_at, owner_user_id)
             VALUES ('孤儿', '/p', '/c', '/c/k', 'x', NULL)`,
          )
          .run(),
      /NOT NULL/,
    )
    assert.throws(
      () =>
        db
          .prepare(
            `INSERT INTO sync_runtime (library_id, status, pid, kind, started_at, updated_at)
             VALUES (1, 'bad-status', 123, 'full', 'x', 'x')`,
          )
          .run(),
      /CHECK/,
    )
  } finally {
    db.close()
  }
})

for (const version of [11, 12, 13]) {
  test(`v${version} 旧 meta.db 升级：直接走 v14 基线，与全新库 schema 同构且数据不丢`, () => {
    const fresh = new Database(':memory:')
    const upgraded = new Database(':memory:')
    try {
      initializeMetaDb(fresh)

      // 用保留的历史迁移链造出真实的 v11/v12/v13 旧库，再塞业务数据
      runMigrations(upgraded, META_MIGRATIONS.slice(0, version), 'meta.db')
      seedMetaData(upgraded, version)
      assert.equal(currentSchemaVersion(upgraded), version)

      const report = initializeMetaDb(upgraded)
      assert.deepEqual(report, { from: version, to: META_BASELINE_VERSION, applied: [14] })
      assert.deepEqual(
        upgraded.prepare(`SELECT version FROM schema_migrations ORDER BY version`).all() as {
          version: number
        }[],
        [...Array.from({ length: version }, (_, i) => ({ version: i + 1 })), { version: 14 }],
        '保留旧账本记录，只追加基线版本 14',
      )

      assert.deepEqual(
        schemaSnapshot(upgraded),
        schemaSnapshot(fresh),
        `v${version} 升级后的 schema 必须与全新库同构`,
      )
      assert.equal(
        columnsOf(upgraded, 'libraries').includes('pause_watcher_during_transfer'),
        false,
        '最终结构不再带历史列',
      )
      assertSeededDataPreserved(upgraded, version >= 13)

      assert.deepEqual(initializeMetaDb(upgraded).applied, [], '升级完成后再次启动应幂等')
    } finally {
      fresh.close()
      upgraded.close()
    }
  })
}

test('低于最低兼容版本：v10 meta.db 拒绝启动，账本与原数据保持不变', () => {
  const db = new Database(':memory:')
  try {
    runMigrations(db, META_MIGRATIONS.slice(0, META_MIN_COMPATIBLE_VERSION - 1), 'meta.db')
    assert.equal(currentSchemaVersion(db), 10)
    assert.throws(
      () => initializeMetaDb(db),
      (err: unknown) =>
        err instanceof UnsupportedSchemaVersionError &&
        /v10 低于最低兼容版本 v11/.test((err as Error).message),
    )
    assert.equal(currentSchemaVersion(db), 10, '拒绝启动时不能写入基线账本')
    assert.ok(!tablesOf(db).includes('app_settings'), '不能留下半截基线建的表')
  } finally {
    db.close()
  }
})

test('没有迁移账本的远古 meta.db：拒绝当全新库静默建表', () => {
  const db = new Database(':memory:')
  try {
    db.exec(LEGACY_SQL)
    db.prepare(
      `INSERT INTO libraries (id, name, library_root, cache_dir, cookie_dir, created_at, active)
       VALUES (1, '旧库', '/p', '/c', '/c/cookies', '2026-01-01T00:00:00.000Z', 1)`,
    ).run()
    assert.throws(
      () => initializeMetaDb(db),
      (err: unknown) =>
        err instanceof UnsupportedSchemaVersionError &&
        err.legacyWithoutLedger &&
        /没有迁移账本/.test((err as Error).message),
    )
    assert.ok(tablesOf(db).includes('libraries'), '旧表应保留原样，等待用户恢复备份')
    assert.ok(!tablesOf(db).includes('users'), '不能在旧表上再混建一半新表')
    assert.equal((db.prepare(`SELECT count(*) AS c FROM libraries`).get() as { c: number }).c, 1)
  } finally {
    db.close()
  }
})

test('getMetaDb 接线：临时目录里的真实 meta.db 走基线并可正常读写', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meta-mig-'))
  const original = config.metaDbPath
  config.metaDbPath = path.join(dir, 'meta.db')
  closeMetaDb()
  try {
    const meta = getMetaDb()
    assert.equal(currentSchemaVersion(meta), META_BASELINE_VERSION)
    meta.prepare(`INSERT INTO users (username, is_super, created_at) VALUES ('u', 1, 'x')`).run()
    meta
      .prepare(
        `INSERT INTO libraries (id, name, library_root, cache_dir, cookie_dir, created_at, owner_user_id)
         VALUES (1, '库A', '/a/p', '/a/c', '/a/c/cookies', '2026-12-13T00:00:00.000Z', 1)`,
      )
      .run()
    const rows = listLibraries()
    assert.equal(rows.length, 1)
    assert.equal(rows[0].until_found, 20, '新建库的同步参数应取建表默认值')
    assert.equal(rows[0].detail_cache_days, 90, '未设 DETAIL_CACHE_DAYS 时默认 90 天')
    assert.ok(
      !('pause_watcher_during_transfer' in rows[0]),
      '新建库不再带已删除的历史列 pause_watcher_during_transfer',
    )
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
