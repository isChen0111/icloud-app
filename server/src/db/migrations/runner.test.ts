/**
 * 版本化迁移执行器单元测试（阶段 2-1）
 *
 * 这层是「所有库升级的底座」，它错了后果是**静默的**：迁移可能被跳过、
 * 被重复执行、或执行一半没回滚。所以用纯内存库把四条不变量固定下来：
 *
 *  1. 全新库从 v0 跑到最新，账本逐条留痕；
 *  2. 已是最新的库再跑一次：不执行任何迁移（幂等）；
 *  3. 单条迁移抛错 → 整条回滚且不记账（下次启动会重试，而不是「记成完成」）；
 *  4. 库版本高于程序认识的版本 → 直接拒绝启动（防止新版建的表被旧版写坏）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { SchemaTooNewError, currentSchemaVersion, runMigrations, type Migration } from './runner.js'

function memoryDb(): Database.Database {
  return new Database(':memory:')
}

const SAMPLE: Migration[] = [
  {
    version: 1,
    name: 'create-t',
    up: (db) => db.exec(`CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)`),
  },
  { version: 2, name: 'add-name', up: (db) => db.exec(`INSERT INTO t (name) VALUES ('x')`) },
]

test('全新库：按序执行全部迁移并在账本留痕', () => {
  const db = memoryDb()
  try {
    assert.equal(currentSchemaVersion(db), 0, '全新库没有账本表，版本应为 0')
    const report = runMigrations(db, SAMPLE, 'test.db')
    assert.deepEqual(report, { from: 0, to: 2, applied: [1, 2] })

    const ledger = db.prepare(`SELECT version, name FROM schema_migrations ORDER BY version`).all()
    assert.deepEqual(ledger, [
      { version: 1, name: 'create-t' },
      { version: 2, name: 'add-name' },
    ])
    assert.equal((db.prepare(`SELECT count(*) AS c FROM t`).get() as { c: number }).c, 1)
  } finally {
    db.close()
  }
})

test('已是最新：第二次运行不执行任何迁移（幂等）', () => {
  const db = memoryDb()
  try {
    runMigrations(db, SAMPLE, 'test.db')
    const again = runMigrations(db, SAMPLE, 'test.db')
    assert.deepEqual(again, { from: 2, to: 2, applied: [] }, '第二次应一条都不跑')
    assert.equal(
      (db.prepare(`SELECT count(*) AS c FROM t`).get() as { c: number }).c,
      1,
      '数据不能被再写一遍',
    )
  } finally {
    db.close()
  }
})

test('中途失败：整条回滚且不记账，修复后的下一版能接上', () => {
  const db = memoryDb()
  try {
    const migrations: Migration[] = [
      ...SAMPLE,
      {
        version: 3,
        name: 'broken',
        up: (d) => {
          d.exec(`CREATE TABLE half (id INTEGER)`)
          throw new Error('模拟迁移写错')
        },
      },
    ]
    assert.throws(() => runMigrations(db, migrations, 'test.db'), /模拟迁移写错/)

    assert.equal(currentSchemaVersion(db), 2, '失败的那条不能记账')
    const half = db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='half'`).get()
    assert.equal(half, undefined, '同一条迁移里先建的表必须一起回滚（否则下次重启会撞「表已存在」）')

    // 修好 v3 后再跑：只补 v3，前面两条不重复执行
    const fixed = migrations.map((m) =>
      m.version === 3 ? { ...m, up: (d: Database.Database) => d.exec(`CREATE TABLE ok (id INTEGER)`) } : m,
    )
    const report = runMigrations(db, fixed, 'test.db')
    assert.deepEqual(report.applied, [3])
  } finally {
    db.close()
  }
})

test('库版本高于程序版本：拒绝启动并说明原因', () => {
  const db = memoryDb()
  try {
    runMigrations(db, SAMPLE, 'test.db')
    db.prepare(`INSERT INTO schema_migrations (version, name, applied_at) VALUES (99, 'future', ?)`).run(
      new Date().toISOString(),
    )
    assert.throws(
      () => runMigrations(db, SAMPLE, 'test.db'),
      (err: unknown) =>
        err instanceof SchemaTooNewError && /v99 高于本程序支持的 v2/.test((err as Error).message),
    )
  } finally {
    db.close()
  }
})

test('迁移脚本定义非法：版本不连续时启动即报错（不等用户升到那一步才发现）', () => {
  const db = memoryDb()
  try {
    const gap: Migration[] = [
      { version: 1, name: 'a', up: () => {} },
      { version: 3, name: 'c', up: () => {} },
    ]
    assert.throws(() => runMigrations(db, gap, 'test.db'), /版本必须从 1 连续递增/)
    const dup: Migration[] = [
      { version: 1, name: 'a', up: () => {} },
      { version: 1, name: 'b', up: () => {} },
    ]
    assert.throws(() => runMigrations(db, dup, 'test.db'), /版本必须从 1 连续递增/)
  } finally {
    db.close()
  }
})
