/**
 * 照片库（library.db）迁移测试（阶段 2-1）
 *
 * 覆盖两条真实路径：
 *  - **新建库**：全新文件从零建到最新版；
 *  - **老库升级**：手写一份「改造前」的建表 SQL（没有 source 列、没有 app_meta 表），
 *    插几条数据，再走真实初始化，断言补列/回填/时间基准统一都做对了。
 *
 * 为什么老库必须手写结构与当前 SCHEMA_SQL 不同的库：改造前就有过教训——
 * 用当前 SCHEMA_SQL 造「旧库」，造出来的库天生带新列，恰好绕过「补列顺序」这类坑，
 * 测试全绿而真实升级路径 500。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { initializeLibraryDb } from './libraryMigrations.js'
import { LIBRARY_MIGRATIONS } from './libraryMigrations.js'
import { currentSchemaVersion, runMigrations } from './migrations/runner.js'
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

/** 改造前的 assets 结构：没有 source，也没有 app_meta / schema_migrations 两张表 */
const LEGACY_SQL = `
  CREATE TABLE assets (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    file_path      TEXT NOT NULL UNIQUE,
    type           TEXT NOT NULL,
    filename       TEXT NOT NULL,
    date_taken     TEXT NOT NULL,
    width          INTEGER,
    height         INTEGER,
    duration       REAL,
    orientation    INTEGER,
    gps_lat        REAL,
    gps_lon        REAL,
    live_video     TEXT,
    content_identifier TEXT,
    live_video_cid TEXT,
    meta_source    TEXT,
    thumb_status   TEXT DEFAULT 'pending',
    thumb_error    TEXT,
    thumb_ignored  INTEGER NOT NULL DEFAULT 0,
    detail_status  TEXT DEFAULT 'pending',
    file_size      INTEGER,
    file_mtime     INTEGER,
    checksum       TEXT
  );
  CREATE INDEX idx_assets_date ON assets(date_taken DESC, id DESC);
  CREATE INDEX idx_assets_type ON assets(type);
  CREATE VIRTUAL TABLE assets_fts USING fts5(
    search_text, date_taken, date_compact, tokenize = 'trigram'
  );
`

test('新建库：一次建到最新版，列/索引/账本齐全', () => {
  const db = memoryDb()
  try {
    const report = initializeLibraryDb(db)
    assert.deepEqual(report, {
      from: 0,
      to: LIBRARY_MIGRATIONS.length,
      applied: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
    })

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
    assert.ok(!columns.includes('date_taken'), 'v10 起兼容列 date_taken 应已移除')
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
    assert.ok(indexes.includes('idx_assets_source_date'), '来源索引')
    assert.ok(indexes.includes('idx_assets_type_date'), '类型+时间索引')
    assert.ok(indexes.includes('idx_assets_filename_local'), '重复检测：文件名+本地拍摄时间')
    assert.ok(!indexes.includes('idx_assets_date'), '旧排序索引应移除')
    assert.ok(!indexes.includes('idx_assets_filename_date'), '旧重复索引应移除')
    assert.ok(indexes.includes('idx_assets_cid'), '重复检测：实况 UUID')
    assert.ok(indexes.includes('idx_assets_dup_of'), '照片墙排除已标记行')

    // 空库也应能立即写入并搜到：证明 assets_fts 是有效虚拟表而不是空壳
    // （索引由扫描流程在入库时同写，这里手工补一条）
    const taken = '2026-08-14T10:00:00+08:00'
    db.prepare(
      `INSERT INTO assets (id, file_path, type, filename, source, taken_at_utc, taken_at_local,
         tz_offset_minutes, tz_source, date_source, date_confidence, date_precision, date_raw)
       VALUES (1, 'icloud\\2026\\08\\14\\A.HEIC', 'photo', 'A.HEIC', 'icloud',
         '2026-08-14T02:00:00.000Z', ?, 480, 'exif', 'exif', 'high', 'second', ?)`,
    ).run(taken, taken)
    db.prepare(
      `INSERT INTO assets_fts (rowid, search_text, date_local, date_compact) VALUES (1, ?, ?, ?)`,
    ).run('a.heic', taken, toDateCompact(taken))
    const hit = db.prepare(`SELECT count(*) AS c FROM assets_fts WHERE assets_fts MATCH ?`).get('20260814')
    assert.equal((hit as { c: number }).c, 1)
  } finally {
    db.close()
  }
})

test('老库升级：补 source 列、回填来源、建索引、统一时间基准', () => {
  const db = memoryDb()
  try {
    db.exec(LEGACY_SQL)
    const insert = db.prepare(
      `INSERT INTO assets (id, file_path, type, filename, date_taken) VALUES (?, ?, 'photo', ?, ?)`,
    )
    // 三条：icloud 下载 / import 导入 / 旧版本直接放在库根（本质也是 iCloud）
    insert.run(1, 'icloud\\2026\\08\\14\\A.HEIC', 'A.HEIC', '2026-08-14T10:00:00.000Z')
    insert.run(2, 'import\\2026\\08\\14\\B.HEIC', 'B.HEIC', '2026-08-14T11:00:00.000Z')
    insert.run(3, '2024\\09\\13\\C.HEIC', 'C.HEIC', '2024-09-13T09:00:00.000Z')

    assert.ok(!columnsOf(db, 'assets').includes('source'), '前置：老库确实没有 source 列')
    assert.ok(!columnsOf(db, 'assets').includes('dup_of'), '前置：老库确实没有 dup_of 列')

    initializeLibraryDb(db)

    assert.ok(columnsOf(db, 'assets').includes('source'), '升级后应补上 source 列')
    assert.ok(columnsOf(db, 'assets').includes('dup_of'), '升级后应补上 dup_of 列（v4）')
    const dups = db.prepare(`SELECT COUNT(*) AS c FROM assets WHERE dup_of IS NULL`).get() as { c: number }
    assert.equal(dups.c, 3, '存量行升级后 dup_of 应为 NULL（= 正常展示，不改变原行为）')
    assert.ok(columnsOf(db, 'assets').includes('dup_ignored'), '升级后应补上 dup_ignored 列（v5）')
    const ignored = db.prepare(`SELECT COUNT(*) AS c FROM assets WHERE dup_ignored = 0`).get() as {
      c: number
    }
    assert.equal(ignored.c, 3, '存量行 dup_ignored 应为 0（= 没判断过），不改变原行为')
    assert.ok(indexesOf(db).includes('idx_assets_source_date'), '补列后必须建上来源索引')
    assert.equal(currentSchemaVersion(db), LIBRARY_MIGRATIONS.length)
    assert.ok(columnsOf(db, 'assets').includes('taken_at_local'), '升级后应补上新日期列')
    assert.ok(!columnsOf(db, 'assets').includes('date_taken'), '升级到最新版后旧 date_taken 应已移除')

    const rows = db.prepare(`SELECT id, source, taken_at_local FROM assets ORDER BY id`).all() as {
      id: number
      source: string
      taken_at_local: string
    }[]
    assert.deepEqual(
      rows.map((r) => r.source),
      ['icloud', 'import', 'icloud'],
      '按路径首段回填：import 前缀才是导入，其余算 iCloud',
    )
    for (const row of rows) {
      assert.ok(
        hasTimezoneOffset(row.taken_at_local),
        `id=${row.id} 应统一成带偏移的表示：${row.taken_at_local}`,
      )
    }
    // v8：旧行派生双时间字段（legacy/medium），不自动重探
    const v8Rows = db
      .prepare(
        `SELECT taken_at_utc, taken_at_local, date_source, date_confidence, tz_offset_minutes FROM assets ORDER BY id`,
      )
      .all() as {
      taken_at_utc: string
      taken_at_local: string
      date_source: string
      date_confidence: string
      tz_offset_minutes: number
    }[]
    for (const r of v8Rows) {
      assert.equal(r.date_source, 'legacy')
      assert.equal(r.date_confidence, 'medium')
      assert.match(r.taken_at_utc, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/)
      assert.ok(hasTimezoneOffset(r.taken_at_local))
      assert.ok(typeof r.tz_offset_minutes === 'number')
    }
    assert.ok(indexesOf(db).includes('idx_assets_taken_utc'), 'v8 应建 UTC 排序索引')

    // FTS 必须跟着日期列一起重建，否则搜索与主表是两套数据
    const fts = db.prepare(`SELECT rowid, date_local, date_compact FROM assets_fts ORDER BY rowid`).all() as {
      rowid: number
      date_local: string
      date_compact: string
    }[]
    assert.equal(fts.length, rows.length, '索引行数应等于资产数')
    for (const row of fts) {
      const main = rows.find((r) => r.id === row.rowid)!
      assert.equal(row.date_local, main.taken_at_local, `rowid=${row.rowid} 的 FTS 日期应与主表一致`)
      assert.equal(row.date_compact, toDateCompact(main.taken_at_local))
    }
  } finally {
    db.close()
  }
})

test('老库已有 date_basis=1（改造前跑过 R-08）：不能再二次换算时间', () => {
  const db = memoryDb()
  try {
    db.exec(LEGACY_SQL)
    db.exec(`CREATE TABLE app_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`)
    db.prepare(`INSERT INTO app_meta (key, value) VALUES ('date_basis', '1')`).run()
    const done = '2026-08-14T10:00:00+08:00'
    db.prepare(
      `INSERT INTO assets (id, file_path, type, filename, date_taken) VALUES (1, ?, 'photo', ?, ?)`,
    ).run('icloud\\2026\\08\\14\\A.HEIC', 'A.HEIC', done)

    initializeLibraryDb(db)

    const row = db.prepare(`SELECT taken_at_local FROM assets WHERE id = 1`).get() as {
      taken_at_local: string
    }
    assert.equal(row.taken_at_local, done, '已迁移过的库必须原样保留')
  } finally {
    db.close()
  }
})

test('幂等：第二次初始化不执行任何迁移、不改动数据', () => {
  const db = memoryDb()
  try {
    db.exec(LEGACY_SQL)
    db.prepare(
      `INSERT INTO assets (id, file_path, type, filename, date_taken) VALUES (1, ?, 'photo', ?, ?)`,
    ).run('icloud\\2026\\08\\14\\A.HEIC', 'A.HEIC', '2026-08-14T10:00:00.000Z')
    initializeLibraryDb(db)
    const snapshot = db
      .prepare(`SELECT id, source, taken_at_utc, taken_at_local FROM assets ORDER BY id`)
      .all()

    const again = initializeLibraryDb(db)
    assert.deepEqual(again.applied, [], '第二次启动不应再跑迁移')
    assert.deepEqual(
      db.prepare(`SELECT id, source, taken_at_utc, taken_at_local FROM assets ORDER BY id`).all(),
      snapshot,
    )
  } finally {
    db.close()
  }
})

/**
 * 两条路径之间已知且无害的表皮差异：列默认值。
 *
 * `orientation`：新建库建表时写了 `DEFAULT 1`，老库升级走的是
 * `addColumnIfMissing(..., 'orientation INTEGER')`（没有默认值）。但**这个默认值从来没生效过**——
 * 扫描入库的 INSERT 显式列出 orientation（`scanner/ingest.ts`），EXIF 没有就是 NULL；
 * 读路径统一 `orientation ?? 1`（`pipeline/thumbnails.ts`）。所以两边的**数据**是一样的。
 *
 * 不修它：SQLite 改列默认值要重建整张表（复制 1.2 万行 + 重放索引），风险远大于收益；
 * 而且改 SCHEMA_SQL 等于改已落账的 v1，正是下面这条用例要防的事。
 */
const KNOWN_DEFAULT_ONLY_DRIFT = new Set(['orientation'])

test('升级路径与全新库产出同一套 schema（守住「已落账的迁移不许改」）', () => {
  const upgraded = memoryDb()
  const fresh = memoryDb()
  try {
    // 升级路径：改造前的表 + 一条存量行，把数据迁移（source 回填 / 时间基准）也走一遍
    upgraded.exec(LEGACY_SQL)
    upgraded
      .prepare(`INSERT INTO assets (id, file_path, type, filename, date_taken) VALUES (1, ?, 'photo', ?, ?)`)
      .run('icloud\\2026\\08\\14\\A.HEIC', 'A.HEIC', '2026-08-14T10:00:00.000Z')
    initializeLibraryDb(upgraded)

    // 全新路径：空库直接建到最新版
    initializeLibraryDb(fresh)

    /** 列按名字排序：两条路径的列**顺序**本来就不同（老库是追加，新库按建表语句），那不是不变量 */
    const columns = (db: Database.Database) =>
      (
        db.prepare(`PRAGMA table_info(assets)`).all() as {
          name: string
          type: string
          notnull: number
          dflt_value: string | null
        }[]
      )
        .map((c) => ({ name: c.name, type: c.type, notnull: c.notnull, dflt: c.dflt_value }))
        .sort((a, b) => a.name.localeCompare(b.name))

    const up = columns(upgraded)
    const freshCols = columns(fresh)

    // 1) 列集合、类型、非空约束必须一模一样 —— 差一列就是「新装能跑、升级报 no such column」
    assert.deepEqual(
      up.map((c) => `${c.name} ${c.type} notnull=${c.notnull}`),
      freshCols.map((c) => `${c.name} ${c.type} notnull=${c.notnull}`),
      '升级出来的库必须与全新库同列同型同约束',
    )

    // 2) 默认值只允许上面点名的那几处差异，其它任何一处都要让人看见
    const freshByName = new Map(freshCols.map((c) => [c.name, c]))
    const defaultDrift = up.filter((c) => freshByName.get(c.name)?.dflt !== c.dflt).map((c) => c.name)
    assert.deepEqual(
      defaultDrift.filter((name) => !KNOWN_DEFAULT_ONLY_DRIFT.has(name)),
      [],
      '出现了未登记的默认值差异：要么补迁移，要么在 KNOWN_DEFAULT_ONLY_DRIFT 里写清为什么不修',
    )

    // 3) 索引与版本号
    assert.deepEqual(
      indexesOf(upgraded).sort(),
      indexesOf(fresh).sort(),
      '索引必须一致（缺索引=慢，不是错，但同样是漂移）',
    )
    assert.equal(currentSchemaVersion(upgraded), currentSchemaVersion(fresh), '两条路径都应停在最新版')
  } finally {
    upgraded.close()
    fresh.close()
  }
})

test('v9 清理旧日期表达式索引：删掉 COALESCE 索引，改按 taken_at_* 直接列建索引', () => {
  const db = memoryDb()
  try {
    // 先停在 v8（仍保留 date_taken 与新列）：v8 曾建表达式索引，来源/类型索引仍按 date_taken 排序
    runMigrations(db, LIBRARY_MIGRATIONS.slice(0, 8), 'library.db')
    const report = runMigrations(db, LIBRARY_MIGRATIONS.slice(0, 9), 'library.db')
    assert.deepEqual(report.applied, [9], '只应执行 v9')

    const indexSql = new Map(
      (
        db
          .prepare(`SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'assets'`)
          .all() as { name: string; sql: string }[]
      ).map((r) => [r.name, r.sql]),
    )
    assert.equal(
      indexSql.get('idx_assets_sort_utc'),
      undefined,
      '表达式排序索引应删除（idx_assets_taken_utc 已覆盖）',
    )
    assert.match(
      indexSql.get('idx_assets_month_local') ?? '',
      /ON assets\(taken_at_local, taken_at_utc DESC, id DESC\)/,
    )
    assert.match(
      indexSql.get('idx_assets_source_date') ?? '',
      /ON assets\(source, taken_at_utc DESC, id DESC\)/,
    )
    assert.match(indexSql.get('idx_assets_type_date') ?? '', /ON assets\(type, taken_at_utc DESC, id DESC\)/)
    for (const [name, sql] of indexSql) {
      if (name.startsWith('idx_assets')) assert.doesNotMatch(sql, /COALESCE\(/i, `${name} 不应再是表达式索引`)
    }
  } finally {
    db.close()
  }
})

test('v10：新日期列有空值时中止升级，原表与账本保持不变', () => {
  const db = memoryDb()
  try {
    runMigrations(db, LIBRARY_MIGRATIONS.slice(0, 9), 'library.db')
    db.prepare(
      `INSERT INTO assets (id, file_path, type, filename, date_taken)
       VALUES (1, 'icloud/2026/08/14/MISSING.HEIC', 'photo', 'MISSING.HEIC', '2026-08-14T10:00:00+08:00')`,
    ).run()

    assert.throws(() => initializeLibraryDb(db), /v10 中止：仍有 1 行缺少新日期字段/)
    assert.equal(currentSchemaVersion(db), 9, '失败的迁移不应记账')
    assert.ok(columnsOf(db, 'assets').includes('date_taken'), '回滚后原表结构应保持不变')
    assert.equal((db.prepare(`SELECT count(*) AS c FROM assets`).get() as { c: number }).c, 1)
  } finally {
    db.close()
  }
})

test('v10：重建表时保留 AUTOINCREMENT 序号，不复用已删除的 id', () => {
  const db = memoryDb()
  try {
    runMigrations(db, LIBRARY_MIGRATIONS.slice(0, 9), 'library.db')
    const insert = db.prepare(
      `INSERT INTO assets (id, file_path, type, filename, date_taken, taken_at_utc, taken_at_local,
         tz_offset_minutes, tz_source, date_source, date_confidence, date_precision)
       VALUES (?, ?, 'photo', ?, '2026-08-14T10:00:00+08:00', '2026-08-14T02:00:00.000Z',
         '2026-08-14T10:00:00+08:00', 480, 'exif', 'exif', 'high', 'second')`,
    )
    insert.run(1, 'icloud/2026/08/14/KEEP.HEIC', 'KEEP.HEIC')
    insert.run(50, 'icloud/2026/08/14/GONE.HEIC', 'GONE.HEIC')
    db.prepare(`DELETE FROM assets WHERE id = 50`).run()

    initializeLibraryDb(db)
    assert.equal(columnsOf(db, 'assets').includes('date_taken'), false)
    const seq = (db.prepare(`SELECT seq FROM sqlite_sequence WHERE name = 'assets'`).get() as { seq: number })
      .seq
    assert.equal(seq, 50, '表重建后原自增序号应保留')
    const next = Number(
      db
        .prepare(
          `INSERT INTO assets (file_path, type, filename, taken_at_utc, taken_at_local,
             tz_offset_minutes, tz_source, date_source, date_confidence, date_precision)
           VALUES ('icloud/2026/08/14/NEXT.HEIC', 'photo', 'NEXT.HEIC', '2026-08-14T02:00:00.000Z',
             '2026-08-14T10:00:00+08:00', 480, 'exif', 'exif', 'high', 'second')`,
        )
        .run().lastInsertRowid,
    )
    assert.equal(next, 51, '下一个 id 应接着原序号，不能复用 50')
  } finally {
    db.close()
  }
})

test('v6 自愈：dup_of 指向已删除的行 → 升级时置空（那份照片恢复可见）', () => {
  const db = memoryDb()
  try {
    // 停在 v5 的真实老库结构（仍有 date_taken、没有 v8 新日期列）
    runMigrations(db, LIBRARY_MIGRATIONS.slice(0, 5), 'library.db')
    const insert = db.prepare(
      `INSERT INTO assets (file_path, type, filename, date_taken, source) VALUES (?, 'photo', 'X.HEIC', ?, ?)`,
    )
    const keep = Number(
      insert.run('icloud\\2026\\12\\06\\X.HEIC', '2026-12-06T18:50:32+08:00', 'icloud').lastInsertRowid,
    )
    const dup = Number(
      insert.run('import\\2026\\12\\6\\X.HEIC', '2026-12-06T18:50:32+08:00', 'import').lastInsertRowid,
    )
    db.prepare(`UPDATE assets SET dup_of = ? WHERE id = ?`).run(keep, dup)

    // 制造幽灵：保留项被删（旧版删除路径没清标记）
    db.prepare(`DELETE FROM assets WHERE id = ?`).run(keep)

    const visible = () =>
      db.prepare(`SELECT COUNT(*) AS c FROM assets WHERE id = ? AND dup_of IS NULL`).get(dup) as { c: number }
    assert.equal(visible().c, 0, '前置：这一行确实被 dup_of 藏起来了')

    const report = initializeLibraryDb(db)
    assert.deepEqual(report.applied, [6, 7, 8, 9, 10], '从 v5 升级应补跑 v6 到 v10')
    assert.equal(visible().c, 1, 'v6 之后 dup_of 置空 → 照片墙重新可以看到')

    // 幂等：再跑一次没有待执行迁移，也不会把正常的标记清掉
    db.prepare(`UPDATE assets SET dup_of = ? WHERE id = ?`).run(dup, dup)
    assert.deepEqual(initializeLibraryDb(db).applied, [], '第二次不该再跑任何迁移')
    const stillMarked = db.prepare(`SELECT dup_of FROM assets WHERE id = ?`).get(dup) as {
      dup_of: number | null
    }
    assert.equal(stillMarked.dup_of, dup, 'v6 只清指向不存在行的标记，不碰自指的合法标记（此处仅验证不误伤）')
  } finally {
    db.close()
  }
})
