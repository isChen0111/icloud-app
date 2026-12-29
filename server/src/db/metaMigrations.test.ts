/**
 * 注册表（meta.db）迁移测试
 *
 * meta.db 很小，但它决定「所有库还在不在」：这条迁移把列补错/回填错，
 * 用户会看到库凭空消失或配置变默认值。所以除了全新库，还必须造一个**真正缺列**的老注册表。
 *
 * v4/v5 之后多了两个更危险的动作：删 `users.role`、重建 `libraries` 补 NOT NULL。
 * 前者不可逆，后者一旦丢了 `id`，`lib<id>` 目录就全部对不上——两者都要有用例守着。
 * v7 又是不可逆的一步（列改名），所以额外造一个「停在 v6、数据里有 display_name」的库。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { META_MIGRATIONS, initializeMetaDb } from './metaMigrations.js'
import { currentSchemaVersion, runMigrations } from './migrations/runner.js'
import { closeMetaDb, getMetaDb, listLibraries } from './libraries.js'
import { config } from '../config.js'

function columnsOf(db: Database.Database, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((row) => row.name)
}

function tablesOf(db: Database.Database): string[] {
  return (db.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all() as { name: string }[]).map(
    (r) => r.name,
  )
}

/** 改造前的 libraries 表：没有 until_found / recent_limit / detail_cache_days / owner_user_id */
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
    // 不写死版本号：迁移是会一直加下去的，写死等于每加一版改一次测试
    assert.deepEqual(report, {
      from: 0,
      to: META_MIGRATIONS.length,
      applied: META_MIGRATIONS.map((m) => m.version),
    })
    const columns = columnsOf(db, 'libraries')
    for (const name of ['until_found', 'recent_limit', 'detail_cache_days', 'owner_user_id']) {
      assert.ok(columns.includes(name), `libraries 应有列 ${name}`)
    }
    assert.ok(
      !columns.includes('pause_watcher_during_transfer'),
      'v12 应删除不再参与行为的历史列 pause_watcher_during_transfer',
    )
    const tables = tablesOf(db)
    assert.ok(tables.includes('audit_log'), 'v3 应建出 audit_log')
    assert.ok(!tables.includes('library_members'), 'v5 应删掉成员表')
    assert.equal(currentSchemaVersion(db), META_MIGRATIONS.length)
  } finally {
    db.close()
  }
})

test('v4：users 没有 role 只剩 is_super，session 每人唯一', () => {
  const db = new Database(':memory:')
  try {
    // 先跑一个 v3 时代的库：手工建到 v3 的成本太高，这里直接建表再补记账
    initializeMetaDb(db)
    const userCols = columnsOf(db, 'users')
    assert.ok(userCols.includes('is_super'), 'users 应有 is_super')
    assert.ok(!userCols.includes('role'), 'role 必须删掉：它与「库的主人」同名不同义')
    assert.ok(userCols.includes('nickname'), 'v7 之后有 nickname（用户名/昵称）')
    assert.ok(!userCols.includes('display_name'), 'v7 已把 display_name 改名成 nickname')
    assert.ok(userCols.includes('password_is_default'), 'v8 应有「仍在使用初始密码」标记')

    const indexes = (
      db.prepare(`SELECT name FROM sqlite_master WHERE type='index'`).all() as { name: string }[]
    ).map((r) => r.name)
    assert.ok(indexes.includes('idx_users_single_super'), '唯一超管必须由部分唯一索引兜底')
    assert.ok(indexes.includes('idx_sessions_single'), '单会话必须由唯一索引兜底')

    // 两个超管建不出来
    db.prepare(`INSERT INTO users (username, is_super, created_at) VALUES ('a', 1, 'x')`).run()
    assert.throws(
      () => db.prepare(`INSERT INTO users (username, is_super, created_at) VALUES ('b', 1, 'x')`).run(),
      /UNIQUE/,
    )
    // 普通用户可以有多个
    db.prepare(`INSERT INTO users (username, is_super, created_at) VALUES ('c', 0, 'x')`).run()
    db.prepare(`INSERT INTO users (username, is_super, created_at) VALUES ('d', 0, 'x')`).run()

    // 同一用户第二条会话建不出来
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
  } finally {
    db.close()
  }
})

test('v7：停在 v6 的老库把 display_name 改名 nickname，数据一行不丢', () => {
  const db = new Database(':memory:')
  try {
    // 造出真实历史：v6 时代的表，列还叫 display_name
    runMigrations(db, META_MIGRATIONS.slice(0, 6), 'meta.db')
    assert.ok(columnsOf(db, 'users').includes('display_name'), '前置：v6 的列确实叫 display_name')
    db.prepare(
      `INSERT INTO users (id, username, display_name, created_at) VALUES (1, 'old', '老名字', 'x')`,
    ).run()

    const report = initializeMetaDb(db)
    assert.deepEqual(report.applied, [7, 8, 9, 10, 11, 12, 13], '只补 v7~v13')

    const cols = columnsOf(db, 'users')
    assert.ok(cols.includes('nickname'), '列已改名')
    assert.ok(!cols.includes('display_name'), '旧列名不该还在')
    assert.equal(
      (db.prepare(`SELECT nickname FROM users WHERE id = 1`).get() as { nickname: string }).nickname,
      '老名字',
      '改列名不能丢值',
    )

    // 幂等：再跑什么都不做
    assert.deepEqual(initializeMetaDb(db).applied, [])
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

    const row = db
      .prepare(`SELECT until_found, recent_limit, detail_cache_days FROM libraries WHERE id = 1`)
      .get() as {
      until_found: number
      recent_limit: number
      detail_cache_days: number
    }
    assert.equal(row.until_found, 20)
    assert.equal(row.recent_limit, 0)
    assert.ok(row.detail_cache_days >= 0, '保留期默认值应来自 DETAIL_CACHE_DAYS（或缺省 90）')
    assert.ok(
      !columnsOf(db, 'libraries').includes('pause_watcher_during_transfer'),
      'v12 应删除不再参与行为的历史列',
    )

    // 幂等：再跑一次什么都不发生
    assert.deepEqual(initializeMetaDb(db).applied, [])
  } finally {
    db.close()
  }
})

test('v12：停在 v11 的老库删除 pause_watcher_during_transfer，其余列与数据原样保留', () => {
  const db = new Database(':memory:')
  try {
    runMigrations(db, META_MIGRATIONS.slice(0, 11), 'meta.db')
    assert.ok(columnsOf(db, 'libraries').includes('pause_watcher_during_transfer'), '前置：v11 仍有历史列')
    db.prepare(`INSERT INTO users (id, username, is_super, created_at) VALUES (1, 'u', 1, 'x')`).run()
    db.prepare(
      `INSERT INTO libraries
         (id, name, library_root, cache_dir, cookie_dir, account, auth_status, last_sync_at, created_at,
          until_found, recent_limit, detail_cache_days, owner_user_id, pause_watcher_during_transfer)
       VALUES (7, '老库', '/p', '/c', '/c/k', 'me@example.com', 'authed', 'x', '2026-01-01T00:00:00.000Z',
          15, 30, 45, 1, 0)`,
    ).run()

    const report = initializeMetaDb(db)
    assert.deepEqual(report.applied, [12, 13], '只补 v12、v13')

    assert.ok(!columnsOf(db, 'libraries').includes('pause_watcher_during_transfer'), '历史列已删除')
    const row = db.prepare(`SELECT * FROM libraries WHERE id = 7`).get() as Record<string, unknown>
    assert.equal(row.id, 7, 'id 必须原样保留：lib<id> 目录名由它派生')
    assert.equal(row.name, '老库')
    assert.equal(row.account, 'me@example.com')
    assert.equal(row.until_found, 15)
    assert.equal(row.recent_limit, 30)
    assert.equal(row.detail_cache_days, 45)
    assert.equal(row.owner_user_id, 1)

    // 幂等：再跑什么都不做
    assert.deepEqual(initializeMetaDb(db).applied, [])
  } finally {
    db.close()
  }
})

test('v13：停在 v12 的老库补建 sync_runtime 表，幂等且列结构正确', () => {
  const db = new Database(':memory:')
  try {
    runMigrations(db, META_MIGRATIONS.slice(0, 12), 'meta.db')
    assert.ok(!columnsOf(db, 'sync_runtime').length, '前置：v12 还没有 sync_runtime 表')

    const report = initializeMetaDb(db)
    assert.deepEqual(report.applied, [13], '只补 v13')
    assert.deepEqual(columnsOf(db, 'sync_runtime'), [
      'library_id',
      'status',
      'pid',
      'kind',
      'started_at',
      'updated_at',
    ])
    // CHECK 约束生效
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
    assert.deepEqual(initializeMetaDb(db).applied, [])
  } finally {
    db.close()
  }
})

test('v2/v5：老库升级数据不丢，库名唯一性改「每用户」，无主库回填给超管', () => {
  const db = new Database(':memory:')
  try {
    db.exec(LEGACY_SQL)
    db.prepare(
      `INSERT INTO libraries (id, name, library_root, cache_dir, cookie_dir, created_at, active)
       VALUES (1, '库A', '/a/p', '/a/c', '/a/c/cookies', '2026-01-01T00:00:00.000Z', 1)`,
    ).run()
    db.prepare(
      `INSERT INTO libraries (id, name, library_root, cache_dir, cookie_dir, created_at, active)
       VALUES (2, '库B', '/b/p', '/b/c', '/b/c/cookies', '2026-01-02T00:00:00.000Z', 0)`,
    ).run()

    initializeMetaDb(db)

    // 数据不丢：行、id、显式列都还在（重建表最容易在这漏一列）
    const rows = db.prepare(`SELECT * FROM libraries ORDER BY id`).all() as Record<string, unknown>[]
    assert.equal(rows.length, 2)
    assert.equal(rows[0]!.id, 1, 'id 必须原样保留：lib<id> 目录名由它派生')
    assert.equal(rows[0]!.name, '库A')
    assert.equal(rows[0]!.library_root, '/a/p')
    assert.equal(rows[0]!.active, undefined, 'v9 应移除全局 active 列（多库模型不再有全局激活库）')
    assert.equal(rows[0]!.detail_cache_days, 90, '重建后默认值仍在')
    assert.ok(!('pause_watcher_during_transfer' in rows[0]!), 'v12 应删除不再参与行为的历史列')

    // 有库、没用户 → v5 落一个占位超管并把库全归给它
    const admin = db.prepare(`SELECT id FROM users WHERE is_super = 1`).get() as { id: number } | undefined
    assert.ok(admin, '「有库无用户」的老库必须能升上来，否则没人接得住这些库')
    assert.equal(rows[0]!.owner_user_id, admin!.id)
    assert.equal(rows[1]!.owner_user_id, admin!.id)

    for (const name of ['users', 'sessions', 'audit_log']) {
      assert.ok(tablesOf(db).includes(name), `应建出 ${name} 表`)
    }

    // 每用户唯一：不同用户名下可以同名，同一用户名下不行
    db.prepare(`INSERT INTO users (id, username, is_super, created_at) VALUES (9, 'u2', 0, 'x')`).run()
    assert.throws(
      () =>
        db
          .prepare(
            `INSERT INTO libraries (name, library_root, cache_dir, cookie_dir, created_at, owner_user_id)
             VALUES ('库A', '/p', '/c', '/c/k', 'x', ?)`,
          )
          .run(admin!.id),
      /UNIQUE/,
      '同一用户名下同名库应被唯一索引挡住',
    )
    db.prepare(
      `INSERT INTO libraries (name, library_root, cache_dir, cookie_dir, created_at, owner_user_id)
       VALUES ('库A', '/p', '/c', '/c/k', 'x', 9)`,
    ).run()

    // owner 必填：无主库这条路已经不存在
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
  } finally {
    db.close()
  }
})

test('v6：v4 落账后补建的唯一超管索引（幂等 + 收敛多条超管）', () => {
  const db = new Database(':memory:')
  try {
    // 造出真实故障现场：库停在 v5，且 v4 当时没建索引（迁移体里还没那一行）
    runMigrations(db, META_MIGRATIONS.slice(0, 5), 'meta.db')
    db.exec(`DROP INDEX idx_users_single_super`)
    db.prepare(`INSERT INTO users (id, username, is_super, created_at) VALUES (1, 'a', 1, 'x')`).run()
    db.prepare(`INSERT INTO users (id, username, is_super, created_at) VALUES (2, 'b', 0, 'x')`).run()
    db.prepare(`INSERT INTO users (id, username, is_super, created_at) VALUES (3, 'c', 0, 'x')`).run()
    db.prepare(`UPDATE users SET is_super = 1 WHERE id IN (2, 3)`).run()

    const report = initializeMetaDb(db)
    assert.deepEqual(report.applied, [6, 7, 8, 9, 10, 11, 12, 13], '只补尚未落账的版本，前面几版不重跑')

    const indexes = (
      db.prepare(`SELECT name FROM sqlite_master WHERE type='index'`).all() as { name: string }[]
    ).map((r) => r.name)
    assert.ok(indexes.includes('idx_users_single_super'), '索引必须补回来')

    const supers = db.prepare(`SELECT id FROM users WHERE is_super = 1 ORDER BY id`).all() as {
      id: number
    }[]
    assert.deepEqual(
      supers.map((r) => r.id),
      [1],
      '多条超管要收敛成 id 最小那条（否则建索引会抛错、后端起不来）',
    )

    // 幂等：再跑什么都不做，索引还在
    assert.deepEqual(initializeMetaDb(db).applied, [])
    assert.ok(
      (db.prepare(`SELECT name FROM sqlite_master WHERE name='idx_users_single_super'`).get() as
        { name: string } | undefined) !== undefined,
    )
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
