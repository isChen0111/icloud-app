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
import {
  SchemaTooNewError,
  UnsupportedSchemaVersionError,
  currentSchemaVersion,
  runBaselineMigrations,
  runMigrations,
  type Migration,
  type MigrationPlan,
} from './runner.js'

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

function makePlan(overrides: Partial<MigrationPlan> = {}): MigrationPlan {
  return {
    baseline: {
      version: 3,
      name: 'baseline-v3',
      up: (d) => {
        d.exec(`CREATE TABLE IF NOT EXISTS t (id INTEGER PRIMARY KEY, name TEXT, extra TEXT)`)
        const columns = (d.prepare(`PRAGMA table_info(t)`).all() as { name: string }[]).map((c) => c.name)
        if (!columns.includes('extra')) d.exec(`ALTER TABLE t ADD COLUMN extra TEXT`)
      },
    },
    migrations: [
      { version: 4, name: 'seed', up: (d) => d.exec(`INSERT INTO t (name, extra) VALUES ('delta', 'x')`) },
    ],
    minSupportedVersion: 2,
    ...overrides,
  }
}

test('基线方案：全新库只执行基线及其后增量，不重放折叠前的历史迁移', () => {
  const db = memoryDb()
  try {
    const report = runBaselineMigrations(db, makePlan(), 'test.db')
    assert.deepEqual(report, { from: 0, to: 4, applied: [3, 4] })
    assert.deepEqual(
      db.prepare(`SELECT version, name FROM schema_migrations ORDER BY version`).all(),
      [
        { version: 3, name: 'baseline-v3' },
        { version: 4, name: 'seed' },
      ],
      '账本只记基线与基线后的增量，不出现 1、2',
    )
    assert.equal((db.prepare(`SELECT count(*) AS c FROM t WHERE name='delta'`).get() as { c: number }).c, 1)
    assert.deepEqual(runBaselineMigrations(db, makePlan(), 'test.db').applied, [], '再次运行应幂等')
  } finally {
    db.close()
  }
})

test('基线方案：兼容旧库直接以基线收敛，保留旧账本并追加基线与增量', () => {
  const db = memoryDb()
  try {
    // 先造一个停在 v2 的旧库（历史链），数据要保留
    runMigrations(db, SAMPLE, 'test.db')
    db.prepare(`INSERT INTO t (name) VALUES ('old')`).run()
    assert.equal(currentSchemaVersion(db), 2)

    const report = runBaselineMigrations(db, makePlan(), 'test.db')
    assert.deepEqual(report, { from: 2, to: 4, applied: [3, 4] })
    assert.deepEqual(
      (
        db.prepare(`SELECT version FROM schema_migrations ORDER BY version`).all() as { version: number }[]
      ).map((r) => r.version),
      [1, 2, 3, 4],
      '旧账本 1、2 保留，只追加基线 3 与增量 4',
    )
    const old = db.prepare(`SELECT name, extra FROM t WHERE name = 'old'`).get() as {
      name: string
      extra: string | null
    }
    assert.deepEqual(old, { name: 'old', extra: null }, '旧数据保留，新列补空')
    assert.deepEqual(runBaselineMigrations(db, makePlan(), 'test.db').applied, [])
  } finally {
    db.close()
  }
})

test('基线方案：低于最低兼容版本或没有账本的旧库拒绝启动，不写账本', () => {
  const low = memoryDb()
  try {
    runMigrations(low, SAMPLE.slice(0, 1), 'test.db') // v1，低于 minSupportedVersion=2
    assert.throws(
      () => runBaselineMigrations(low, makePlan(), 'test.db'),
      (err: unknown) =>
        err instanceof UnsupportedSchemaVersionError &&
        err.dbVersion === 1 &&
        /v1 低于最低兼容版本 v2/.test((err as Error).message),
    )
    assert.equal(currentSchemaVersion(low), 1)
    assert.ok(
      !(low.prepare(`PRAGMA table_info(t)`).all() as { name: string }[]).some((c) => c.name === 'extra'),
    )
  } finally {
    low.close()
  }

  const legacy = memoryDb()
  try {
    legacy.exec(`CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)`)
    assert.throws(
      () => runBaselineMigrations(legacy, makePlan({ detectLegacyWithoutLedger: () => true }), 'test.db'),
      (err: unknown) =>
        err instanceof UnsupportedSchemaVersionError &&
        err.legacyWithoutLedger &&
        /没有迁移账本/.test((err as Error).message),
    )
    assert.equal(currentSchemaVersion(legacy), 0)
  } finally {
    legacy.close()
  }
})

test('基线方案：失败即回滚且不记账；版本高于支持值拒绝启动；方案不连续启动即报错', () => {
  const db = memoryDb()
  try {
    const broken: MigrationPlan = makePlan({
      baseline: {
        version: 3,
        name: 'broken',
        up: (d) => {
          d.exec(`CREATE TABLE half (id INTEGER)`)
          throw new Error('模拟基线写错')
        },
      },
      migrations: [],
    })
    assert.throws(() => runBaselineMigrations(db, broken, 'test.db'), /模拟基线写错/)
    assert.equal(currentSchemaVersion(db), 0, '失败的基线不能记账')
    assert.equal(
      db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='half'`).get(),
      undefined,
      '基线里已建的表要一起回滚',
    )

    runBaselineMigrations(db, makePlan(), 'test.db')
    db.prepare(`INSERT INTO schema_migrations (version, name, applied_at) VALUES (99, 'future', ?)`).run(
      new Date().toISOString(),
    )
    assert.throws(
      () => runBaselineMigrations(db, makePlan(), 'test.db'),
      (err: unknown) =>
        err instanceof SchemaTooNewError && /v99 高于本程序支持的 v4/.test((err as Error).message),
    )
  } finally {
    db.close()
  }

  const gapDb = memoryDb()
  try {
    assert.throws(
      () =>
        runBaselineMigrations(
          gapDb,
          makePlan({ migrations: [{ version: 5, name: 'gap', up: () => {} }] }),
          'test.db',
        ),
      /基线后的第 1 条迁移版本号是 v5，应为 v4/,
    )
  } finally {
    gapDb.close()
  }
})
