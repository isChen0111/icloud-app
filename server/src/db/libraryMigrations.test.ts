/**
 * 照片库（library.db）迁移测试（基线折叠后）
 *
 * 当前正式路径：全新库与 v10 旧库都经 v11 基线收敛到同一最终结构；
 * 低于 v10 或无账本的旧库必须明确拒绝启动。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import {
  LIBRARY_BASELINE_VERSION,
  LIBRARY_MIGRATIONS,
  LIBRARY_MIN_COMPATIBLE_VERSION,
  initializeLibraryDb,
} from './libraryMigrations.js'
import { UnsupportedSchemaVersionError, currentSchemaVersion, runMigrations } from './migrations/runner.js'
import { schemaSnapshot } from '../test-utils/schemaSnapshot.js'
import { hasTimezoneOffset, toDateCompact } from '../utils/date.js'

function memoryDb(): Database.Database {
  return new Database(':memory:')
}

function columnsOf(db: Database.Database, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((row) => row.name)
}

function indexesOf(db: Database.Database): string[] {
  return (
    db.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'assets'`).all() as {
      name: string
    }[]
  ).map((row) => row.name)
}

const SEED_TAKEN_LOCAL = '2026-08-14T10:00:00+08:00'
const SEED_TAKEN_UTC = '2026-08-14T02:00:00.000Z'

function seedV10Data(db: Database.Database): void {
  db.prepare(
    `INSERT INTO assets (id, file_path, type, filename, source, taken_at_utc, taken_at_local,
       tz_offset_minutes, tz_source, date_source, date_confidence, date_precision, date_raw)
     VALUES (1, 'icloud\\2026\\08\\14\\A.HEIC', 'photo', 'A.HEIC', 'icloud',
       ?, ?, 480, 'exif', 'exif', 'high', 'second', ?)`,
  ).run(SEED_TAKEN_UTC, SEED_TAKEN_LOCAL, SEED_TAKEN_LOCAL)
  db.prepare(
    `INSERT INTO media_manifest (rel_path, kind, size, mtime_ms)
     VALUES ('icloud\\2026\\08\\14\\A.HEIC', 'photo', 12345, 1700000000000)`,
  ).run()
  db.prepare(`INSERT INTO app_meta (key, value) VALUES ('data_version', '7')`).run()
}

test('新建库：只执行 v11 基线一次，表/列/索引/FTS 齐全', () => {
  const db = memoryDb()
  try {
    const report = initializeLibraryDb(db)
    assert.deepEqual(report, { from: 0, to: LIBRARY_BASELINE_VERSION, applied: [11] })
    assert.deepEqual(
      db.prepare(`SELECT version, name FROM schema_migrations ORDER BY version`).all(),
      [{ version: 11, name: 'baseline-v11' }],
      '全新库账本只记一行基线，不再重放 v1~v10',
    )

    const columns = columnsOf(db, 'assets')
    for (const name of [
      'source',
      'thumb_error',
      'thumb_ignored',
      'file_size',
      'file_mtime',
      'content_identifier',
      'live_video_cid',
      'meta_source',
      'dup_of',
      'dup_ignored',
      'taken_at_utc',
      'taken_at_local',
      'tz_offset_minutes',
      'tz_source',
      'date_source',
      'date_confidence',
      'date_precision',
      'date_raw',
    ]) {
      assert.ok(columns.includes(name), `assets 应有列 ${name}`)
    }
    assert.ok(!columns.includes('date_taken'), '最终结构不应再有兼容列 date_taken')
    const notNull = new Map(
      (db.prepare(`PRAGMA table_info(assets)`).all() as { name: string; notnull: number }[]).map((c) => [
        c.name,
        c.notnull,
      ]),
    )
    for (const name of [
      'taken_at_utc',
      'taken_at_local',
      'tz_offset_minutes',
      'tz_source',
      'date_source',
      'date_confidence',
      'date_precision',
    ]) {
      assert.equal(notNull.get(name), 1, `${name} 应为 NOT NULL`)
    }

    const indexes = indexesOf(db)
    for (const name of [
      'idx_assets_type',
      'idx_assets_thumb_status',
      'idx_assets_taken_utc',
      'idx_assets_month_local',
      'idx_assets_source_date',
      'idx_assets_type_date',
      'idx_assets_cid',
      'idx_assets_dup_of',
      'idx_assets_filename_local',
    ]) {
      assert.ok(indexes.includes(name), `应建出索引 ${name}`)
    }
    assert.ok(!indexes.includes('idx_assets_date'), '旧排序索引不应存在')
    assert.ok(!indexes.includes('idx_assets_filename_date'), '旧重复索引不应存在')

    // 空库也应能立即写入并搜到：证明 assets_fts 是有效虚拟表而不是空壳
    db.prepare(
      `INSERT INTO assets (id, file_path, type, filename, source, taken_at_utc, taken_at_local,
         tz_offset_minutes, tz_source, date_source, date_confidence, date_precision, date_raw)
       VALUES (1, 'icloud\\2026\\08\\14\\A.HEIC', 'photo', 'A.HEIC', 'icloud',
         ?, ?, 480, 'exif', 'exif', 'high', 'second', ?)`,
    ).run(SEED_TAKEN_UTC, SEED_TAKEN_LOCAL, SEED_TAKEN_LOCAL)
    db.prepare(
      `INSERT INTO assets_fts (rowid, search_text, date_local, date_compact) VALUES (1, ?, ?, ?)`,
    ).run('a.heic', SEED_TAKEN_LOCAL, toDateCompact(SEED_TAKEN_LOCAL))
    const hit = db.prepare(`SELECT count(*) AS c FROM assets_fts WHERE assets_fts MATCH ?`).get('20260814')
    assert.equal((hit as { c: number }).c, 1)

    assert.deepEqual(initializeLibraryDb(db).applied, [], '幂等：第二次初始化不执行任何迁移')
  } finally {
    db.close()
  }
})

test('v10 旧库升级：直接走 v11 基线，与全新库 schema 同构且数据不丢', () => {
  const fresh = memoryDb()
  const upgraded = memoryDb()
  try {
    initializeLibraryDb(fresh)

    // 用保留的历史迁移链造出真实 v10 旧库，再塞业务数据
    runMigrations(upgraded, LIBRARY_MIGRATIONS, 'library.db')
    seedV10Data(upgraded)
    assert.equal(currentSchemaVersion(upgraded), 10)
    assert.ok(columnsOf(upgraded, 'assets').includes('taken_at_local'))

    const report = initializeLibraryDb(upgraded)
    assert.deepEqual(report, { from: 10, to: LIBRARY_BASELINE_VERSION, applied: [11] })
    assert.deepEqual(
      upgraded.prepare(`SELECT version FROM schema_migrations ORDER BY version`).all() as {
        version: number
      }[],
      [...Array.from({ length: 10 }, (_, i) => ({ version: i + 1 })), { version: 11 }],
      '保留旧账本 1~10，只追加基线版本 11',
    )

    assert.deepEqual(schemaSnapshot(upgraded), schemaSnapshot(fresh), 'v10 升级后的 schema 必须与全新库同构')

    const row = upgraded
      .prepare(`SELECT id, source, taken_at_local, filename FROM assets WHERE id = 1`)
      .get() as { id: number; source: string; taken_at_local: string; filename: string }
    assert.deepEqual(row, {
      id: 1,
      source: 'icloud',
      taken_at_local: SEED_TAKEN_LOCAL,
      filename: 'A.HEIC',
    })
    assert.ok(hasTimezoneOffset(row.taken_at_local))
    assert.equal(
      (upgraded.prepare(`SELECT value FROM app_meta WHERE key = 'data_version'`).get() as { value: string })
        .value,
      '7',
    )
    assert.equal((upgraded.prepare(`SELECT count(*) AS c FROM media_manifest`).get() as { c: number }).c, 1)

    // FTS 应已按最终结构重建并覆盖存量资产
    const fts = upgraded
      .prepare(`SELECT rowid, date_local, date_compact FROM assets_fts ORDER BY rowid`)
      .all() as { rowid: number; date_local: string; date_compact: string }[]
    assert.deepEqual(fts, [
      { rowid: 1, date_local: SEED_TAKEN_LOCAL, date_compact: toDateCompact(SEED_TAKEN_LOCAL) },
    ])

    assert.deepEqual(initializeLibraryDb(upgraded).applied, [], '升级完成后再次启动应幂等')
  } finally {
    fresh.close()
    upgraded.close()
  }
})

test('低于最低兼容版本：v9 library.db 拒绝启动，账本保持不变', () => {
  const db = memoryDb()
  try {
    runMigrations(db, LIBRARY_MIGRATIONS.slice(0, LIBRARY_MIN_COMPATIBLE_VERSION - 1), 'library.db')
    assert.equal(currentSchemaVersion(db), 9)
    assert.throws(
      () => initializeLibraryDb(db),
      (err: unknown) =>
        err instanceof UnsupportedSchemaVersionError &&
        /v9 低于最低兼容版本 v10/.test((err as Error).message),
    )
    assert.equal(currentSchemaVersion(db), 9, '拒绝启动时不能写入基线账本')
  } finally {
    db.close()
  }
})

test('没有迁移账本的远古 library.db：拒绝当全新库静默建表', () => {
  const db = memoryDb()
  try {
    db.exec(`
      CREATE TABLE assets (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        file_path TEXT NOT NULL UNIQUE,
        type TEXT NOT NULL,
        filename TEXT NOT NULL,
        date_taken TEXT NOT NULL
      );
    `)
    db.prepare(
      `INSERT INTO assets (id, file_path, type, filename, date_taken)
       VALUES (1, 'icloud\\2026\\08\\14\\A.HEIC', 'photo', 'A.HEIC', '2026-08-14T10:00:00+08:00')`,
    ).run()
    assert.throws(
      () => initializeLibraryDb(db),
      (err: unknown) =>
        err instanceof UnsupportedSchemaVersionError &&
        err.legacyWithoutLedger &&
        /没有迁移账本/.test((err as Error).message),
    )
    assert.ok(!columnsOf(db, 'assets').includes('source'), '旧表不能被当成全新库结构继续使用')
    assert.equal((db.prepare(`SELECT count(*) AS c FROM assets`).get() as { c: number }).c, 1)
  } finally {
    db.close()
  }
})
