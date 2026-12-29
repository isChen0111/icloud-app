/**
 * 数据库启动路径回归（R-26 FTS 核对 + 空库首次打开）
 *
 * 基线折叠后，正式启动不再重放 v1~v10 历史迁移；这里聚焦每次启动都会执行的
 * 派生索引核对（reconcileFts）与真实 getDb() 打开路径。旧库迁移兼容由
 * libraryMigrations.test.ts / metaMigrations.test.ts 的基线升级用例覆盖。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import {
  testInLibrary as test,
  initialTestLibraryPaths,
  overridePathsForTest,
} from '../test-utils/libraryScope.js'
import { closeDb, getDb } from './index.js'
import { initializeLibraryDb } from './libraryMigrations.js'
import { FTS_SCHEMA_VERSION } from './schema.js'
import { toDateCompact } from '../utils/date.js'

const originalDbPath = initialTestLibraryPaths().dbPath

interface SeedAsset {
  id: number
  filePath: string
  filename: string
  takenAtLocal: string
}

function makeTmpDbPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'icloud-db-mig-'))
  return path.join(dir, 'library.db')
}

/**
 * 造一个合法的当前版本（账本 v11）库，但把 FTS 表结构和 user_version
 * 刻意退回旧状态，让 getDb() 打开时必须由 reconcileFts 修复。
 */
function seedDbWithLegacyFts(
  dbPath: string,
  assets: SeedAsset[],
  opts: { ftsVersion: number; ftsRowCount?: number },
): void {
  const db = new Database(dbPath)
  try {
    initializeLibraryDb(db)
    const insertAsset = db.prepare(
      `INSERT INTO assets (id, file_path, type, filename, source, taken_at_utc, taken_at_local,
         tz_offset_minutes, tz_source, date_source, date_confidence, date_precision, date_raw)
       VALUES (?, ?, 'photo', ?, 'icloud', ?, ?, 480, 'exif', 'exif', 'high', 'second', ?)`,
    )
    for (const asset of assets) {
      const utc = new Date(asset.takenAtLocal).toISOString()
      insertAsset.run(
        asset.id,
        asset.filePath,
        asset.filename,
        utc,
        asset.takenAtLocal,
        new Date(asset.takenAtLocal).getTime().toString(),
      )
    }

    db.exec(`DROP TABLE assets_fts`)
    const current = opts.ftsVersion >= FTS_SCHEMA_VERSION
    db.exec(
      current
        ? `CREATE VIRTUAL TABLE assets_fts USING fts5(search_text, date_local, date_compact, tokenize = 'trigram')`
        : `CREATE VIRTUAL TABLE assets_fts USING fts5(search_text, date_taken, date_compact, tokenize = 'trigram')`,
    )
    const dateCol = current ? 'date_local' : 'date_taken'
    const insertFts = db.prepare(
      `INSERT INTO assets_fts (rowid, search_text, ${dateCol}, date_compact) VALUES (?, lower(?), ?, ?)`,
    )
    const ftsRows = opts.ftsRowCount ?? assets.length
    assets.slice(0, ftsRows).forEach((asset, index) => {
      const compact =
        !current && index === 1
          ? asset.takenAtLocal.slice(0, 19).replace(/[^0-9]/g, '') // 旧实现：删掉 T（不含时区偏移）
          : toDateCompact(asset.takenAtLocal)
      insertFts.run(asset.id, asset.filename, asset.takenAtLocal, compact)
    })
    db.pragma(`user_version = ${opts.ftsVersion}`)
  } finally {
    db.close()
  }
}

function cleanup(dbPath: string): void {
  closeDb()
  overridePathsForTest({ dbPath: originalDbPath })
  try {
    fs.rmSync(path.dirname(dbPath), { recursive: true, force: true })
  } catch {
    // 临时目录删不掉不影响测试结论，系统会自己清
  }
}

const SAMPLE_ASSETS: SeedAsset[] = [
  {
    id: 1,
    filePath: 'icloud/2024/09/13/IMG_0001.HEIC',
    filename: 'IMG_0001.HEIC',
    takenAtLocal: '2024-09-13T08:40:28+08:00',
  },
  {
    id: 2,
    filePath: 'icloud/2024/09/14/IMG_0002.HEIC',
    filename: 'IMG_0002.HEIC',
    takenAtLocal: '2024-09-14T09:12:03+08:00',
  },
]

test('R-26 回归：旧结构版本启动即重建 FTS，两种历史 date_compact 表示统一为同一种', () => {
  const dbPath = makeTmpDbPath()
  try {
    seedDbWithLegacyFts(dbPath, SAMPLE_ASSETS, { ftsVersion: 2 })
    const seeded = new Database(dbPath, { readonly: true })
    const before = seeded.prepare(`SELECT rowid, date_compact FROM assets_fts ORDER BY rowid`).all() as {
      rowid: number
      date_compact: string
    }[]
    seeded.close()
    assert.deepEqual(
      before.map((r) => r.date_compact),
      ['20240913T084028', '20240914091203'],
      '前置条件：旧库应同时存在「保留 T」与「删掉 T」两种表示',
    )

    overridePathsForTest({ dbPath })
    const db = getDb()

    assert.equal(
      Number(db.pragma('user_version', { simple: true })),
      FTS_SCHEMA_VERSION,
      '重建后结构版本应提升到当前版本',
    )
    const rows = db
      .prepare(`SELECT rowid, date_local, date_compact FROM assets_fts ORDER BY rowid`)
      .all() as { rowid: number; date_local: string; date_compact: string }[]
    assert.equal(rows.length, SAMPLE_ASSETS.length, '重建后索引行数应等于资产数')
    for (const row of rows) {
      assert.equal(row.date_compact, toDateCompact(row.date_local))
    }
    assert.deepEqual(
      rows.map((r) => r.date_compact),
      ['20240913T084028', '20240914T091203'],
    )
  } finally {
    cleanup(dbPath)
  }
})

test('R-26 回归：结构版本已是最新但索引行数落后时，只补齐回填、不改版本', () => {
  const dbPath = makeTmpDbPath()
  try {
    seedDbWithLegacyFts(dbPath, SAMPLE_ASSETS, {
      ftsVersion: FTS_SCHEMA_VERSION,
      ftsRowCount: 1,
    })
    overridePathsForTest({ dbPath })
    const db = getDb()

    assert.equal(Number(db.pragma('user_version', { simple: true })), FTS_SCHEMA_VERSION)
    const rows = db
      .prepare(`SELECT rowid, date_local, date_compact FROM assets_fts ORDER BY rowid`)
      .all() as { rowid: number; date_local: string; date_compact: string }[]
    assert.deepEqual(
      rows.map((r) => r.rowid),
      [1, 2],
      '两个资产都应进索引，缺失的那条要补上',
    )
    for (const row of rows) {
      assert.equal(row.date_compact, toDateCompact(row.date_local))
    }
  } finally {
    cleanup(dbPath)
  }
})

test('全新空库：首次打开即建表、版本置为当前值，且不误报迁移', () => {
  const dbPath = makeTmpDbPath()
  try {
    overridePathsForTest({ dbPath })
    const db = getDb()

    assert.equal(Number(db.pragma('user_version', { simple: true })), FTS_SCHEMA_VERSION)
    assert.equal((db.prepare(`SELECT count(*) AS c FROM assets`).get() as { c: number }).c, 0)
    assert.equal((db.prepare(`SELECT count(*) AS c FROM assets_fts`).get() as { c: number }).c, 0)
    const takenLocal = '2024-09-13T08:40:28+08:00'
    db.prepare(
      `INSERT INTO assets (id, file_path, type, filename, taken_at_utc, taken_at_local,
         tz_offset_minutes, tz_source, date_source, date_confidence, date_precision, date_raw)
       VALUES (1, '2024/09/13/A.HEIC', 'photo', 'A.HEIC', '2024-09-13T00:40:28.000Z', ?,
         480, 'exif', 'exif', 'high', 'second', ?)`,
    ).run(takenLocal, takenLocal)
    db.prepare(
      `INSERT INTO assets_fts(rowid, search_text, date_local, date_compact) VALUES (1, lower('A.HEIC'), ?, ?)`,
    ).run(takenLocal, toDateCompact(takenLocal))
    const hit = db.prepare(`SELECT count(*) AS c FROM assets_fts WHERE assets_fts MATCH ?`).get('20240913')
    assert.equal((hit as { c: number }).c, 1, '写入后应能用紧凑日期搜到')
  } finally {
    cleanup(dbPath)
  }
})
