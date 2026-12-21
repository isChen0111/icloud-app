/**
 * 数据库启动迁移单元测试（R-26 回归保护，2026-10-28）
 *
 * 为什么需要这组测试：
 *   `ensureOpen()` 在每次打开库时都可能改存量数据（补列 / 重建 FTS / 回填索引），
 *   这类代码写错的后果是**静默的**——不报错、不崩，只是数据悄悄变成另一种样子。
 *   R-26 当初是靠一次性临时脚本手验的，验完就删了，没有任何东西拦住后续回归。
 *   这里把「用系统临时目录造一个旧库 → 走真实 getDb() 启动路径 → 断言结果」固定下来，
 *   以后所有针对存量数据的迁移（如 R-08 时间基准统一）都复用同一套骨架。
 *
 * 安全边界：
 *   全程只操作 `os.tmpdir()` 下新建的临时库，不改 `libraryPaths().dbPath` 的默认值（用例结束恢复），
 *   不读写任何真实照片库或 `server/cache`。
 *
 * 覆盖两类迁移：
 *   - R-26 FTS 结构版本与 date_compact 表示统一（3 例）
 *   - R-08 date_taken 基准统一为「本地时间 + 偏移」+ 幂等（2 例）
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
import { DATE_BASIS_VERSION, FTS_SCHEMA_VERSION, SCHEMA_SQL } from './schema.js'
import { hasTimezoneOffset, toDateCompact } from '../utils/date.js'

/** 用例期间会临时改写测试作用域里的 dbPath，结束后恢复成初始值 */
const originalDbPath = initialTestLibraryPaths().dbPath

interface SeedAsset {
  id: number
  filePath: string
  filename: string
  dateTaken: string
}

interface SeedOptions {
  dbPath: string
  assets: SeedAsset[]
  /** 写入的 PRAGMA user_version（模拟旧版本库） */
  ftsVersion: number
  /** 只写前 N 个资产的 FTS 行，省略则全写（模拟「索引行数落后」） */
  ftsRowCount?: number
  /**
   * 自定义 FTS 里的 date_compact 值（模拟历史遗留的多种表示）。
   * 省略时用当前实现 toDateCompact()。
   */
  compactOf?: (asset: SeedAsset, index: number) => string
}

/** 在系统临时目录里分配一个独立的库文件路径 */
function makeTmpDbPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'icloud-db-mig-'))
  return path.join(dir, 'library.db')
}

/**
 * 造一个「旧版本」的库：表结构用当前 SCHEMA_SQL（结构本身没变过），
 * 但把 user_version 和 FTS 内容刻意做成旧格式，让 ensureOpen() 必须动手迁移。
 */
function seedLegacyDb(opts: SeedOptions): void {
  const db = new Database(opts.dbPath)
  try {
    db.exec(SCHEMA_SQL)
    // SCHEMA_SQL 里的 v1 FTS 还是旧列 date_taken；按 seed 指定的结构版本造出对应结构：
    // - 旧版本（< 4）：旧列 date_taken，启动时由 reconcileFts 检测版本不符后重建；
    // - 当前版本（= FTS_SCHEMA_VERSION）：新列 date_local，用来模拟「版本正确但行数落后」。
    db.exec(`DROP TABLE assets_fts`)
    const currentFts = opts.ftsVersion >= FTS_SCHEMA_VERSION
    db.exec(
      currentFts
        ? `CREATE VIRTUAL TABLE assets_fts USING fts5(search_text, date_local, date_compact, tokenize = 'trigram')`
        : `CREATE VIRTUAL TABLE assets_fts USING fts5(search_text, date_taken, date_compact, tokenize = 'trigram')`,
    )
    const ftsDateCol = currentFts ? 'date_local' : 'date_taken'
    const insertAsset = db.prepare(
      `INSERT INTO assets (id, file_path, type, filename, date_taken) VALUES (?, ?, 'photo', ?, ?)`,
    )
    const insertFts = db.prepare(
      `INSERT INTO assets_fts(rowid, search_text, ${ftsDateCol}, date_compact) VALUES (?, lower(?), ?, ?)`,
    )
    const ftsRows = opts.ftsRowCount ?? opts.assets.length
    opts.assets.forEach((asset, index) => {
      insertAsset.run(asset.id, asset.filePath, asset.filename, asset.dateTaken)
      if (index < ftsRows) {
        const compact = opts.compactOf ? opts.compactOf(asset, index) : toDateCompact(asset.dateTaken)
        insertFts.run(asset.id, asset.filename, asset.dateTaken, compact)
      }
    })
    db.pragma(`user_version = ${opts.ftsVersion}`)
  } finally {
    db.close()
  }
}

/** 收尾：关连接（否则 Windows 上 WAL 文件占用删不掉）→ 恢复路径 → 删临时目录 */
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
    filePath: '2024/09/13/IMG_0001.HEIC',
    filename: 'IMG_0001.HEIC',
    dateTaken: '2024-09-13T08:40:28',
  },
  {
    id: 2,
    filePath: '2024/09/14/IMG_0002.HEIC',
    filename: 'IMG_0002.HEIC',
    dateTaken: '2024-09-14T09:12:03',
  },
]

test('R-26 回归：v2 库启动即重建 FTS，两种历史 date_compact 表示统一为同一种', () => {
  const dbPath = makeTmpDbPath()
  try {
    seedLegacyDb({
      dbPath,
      assets: SAMPLE_ASSETS,
      ftsVersion: 2,
      // 复现迁移前的真实状况：扫描入库保留 T、启动回填删掉 T，同一资产两种表示
      compactOf: (asset, index) =>
        index === 0 ? toDateCompact(asset.dateTaken) : asset.dateTaken.replace(/[^0-9]/g, ''),
    })
    // 确认「旧表示」确实被写进去了，否则下面的断言等于没测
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
      .all() as {
      rowid: number
      date_local: string
      date_compact: string
    }[]
    assert.equal(rows.length, SAMPLE_ASSETS.length, '重建后索引行数应等于资产数')
    for (const row of rows) {
      assert.equal(
        row.date_compact,
        toDateCompact(row.date_local),
        `rowid=${row.rowid} 的 date_compact 应与 toDateCompact 一致（两种表示已统一）`,
      )
    }
    // 统一到「保留 T」的表示，而不是相反——这条是 R-26 的结论本身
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
    seedLegacyDb({
      dbPath,
      assets: SAMPLE_ASSETS,
      ftsVersion: FTS_SCHEMA_VERSION,
      ftsRowCount: 1, // 索引只覆盖了 1 个资产（新增资产后未回填的典型状态）
    })
    overridePathsForTest({ dbPath })
    const db = getDb()

    assert.equal(
      Number(db.pragma('user_version', { simple: true })),
      FTS_SCHEMA_VERSION,
      '回填路径不应改结构版本（否则下次启动又会走重建）',
    )
    const rows = db
      .prepare(`SELECT rowid, date_local, date_compact FROM assets_fts ORDER BY rowid`)
      .all() as {
      rowid: number
      date_local: string
      date_compact: string
    }[]
    assert.deepEqual(
      rows.map((r) => r.rowid),
      [1, 2],
      '两个资产都应进索引，缺失的那条要补上',
    )
    for (const row of rows) {
      assert.equal(row.date_compact, toDateCompact(row.date_local), `rowid=${row.rowid} 回填值应正确`)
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
    // 空库要能正常写入并立即可搜：证明 assets_fts 是有效虚拟表而不是空壳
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

test('R-08 回归：date_taken 统一为本地偏移表示，跨月边界归到正确的本地月份', () => {
  const dbPath = makeTmpDbPath()
  try {
    // 三种情况各一行：
    //  A 普通 UTC 表示（EXIF 路径的产物）
    //  B UTC 表示但本地已跨月（按月分组 bug 的复现点）
    //  C 已经是本地偏移表示（迁移必须原样跳过，不能二次换算）
    const assets: SeedAsset[] = [
      { id: 1, filePath: '2024/09/13/A.HEIC', filename: 'A.HEIC', dateTaken: '2024-09-13T00:40:28.000Z' },
      { id: 2, filePath: '2024/10/01/B.HEIC', filename: 'B.HEIC', dateTaken: '2024-09-30T20:00:00.000Z' },
      { id: 3, filePath: '2024/10/01/C.HEIC', filename: 'C.HEIC', dateTaken: '2024-10-01T00:00:00+08:00' },
    ]
    seedLegacyDb({ dbPath, assets, ftsVersion: FTS_SCHEMA_VERSION })

    overridePathsForTest({ dbPath })
    const db = getDb()
    const rows = db.prepare(`SELECT id, taken_at_local FROM assets ORDER BY id`).all() as {
      id: number
      taken_at_local: string
    }[]

    for (const row of rows) {
      const original = assets.find((a) => a.id === row.id)!
      assert.ok(
        hasTimezoneOffset(row.taken_at_local),
        `id=${row.id} 应统一成带偏移的表示: ${row.taken_at_local}`,
      )
      // 不变量一：时刻不变（迁移只换写法，不能挪动照片的真实时间）
      assert.equal(
        new Date(row.taken_at_local).getTime(),
        new Date(original.dateTaken).getTime(),
        `id=${row.id} 迁移后时刻必须与迁移前一致`,
      )
      // 不变量二：按月分组用 substr(taken_at_local,1,7)，结果必须等于该时刻在本机的年月
      const d = new Date(row.taken_at_local)
      const expectedYm = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
      assert.equal(row.taken_at_local.slice(0, 7), expectedYm, `id=${row.id} 月份切片应等于本地年月`)
    }
    // 已带偏移的行保持字节级不变（不二次换算）
    assert.equal(rows[2].taken_at_local, '2024-10-01T00:00:00+08:00', '已完成的行不应被二次改写')

    // FTS 里的日期必须跟着主表一起更新，否则搜索与排序是两套数据
    const ftsRows = db
      .prepare(`SELECT rowid, date_local, date_compact FROM assets_fts ORDER BY rowid`)
      .all() as {
      rowid: number
      date_local: string
      date_compact: string
    }[]
    assert.equal(ftsRows.length, assets.length, '迁移后索引行数应等于资产数')
    for (const row of ftsRows) {
      const main = rows.find((r) => r.id === row.rowid)!
      assert.equal(row.date_local, main.taken_at_local, `rowid=${row.rowid} 的 FTS date_local 应与主表一致`)
      assert.equal(
        row.date_compact,
        toDateCompact(main.taken_at_local),
        `rowid=${row.rowid} 的 date_compact 应同步重算`,
      )
    }

    const mark = db.prepare(`SELECT value FROM app_meta WHERE key = 'date_basis'`).get() as { value: string }
    assert.equal(Number(mark.value), DATE_BASIS_VERSION, '迁移完成状态应写入 app_meta')
  } finally {
    cleanup(dbPath)
  }
})

test('R-08：迁移幂等——再次打开库不再改写已迁移的值', () => {
  const dbPath = makeTmpDbPath()
  try {
    const assets: SeedAsset[] = [
      { id: 1, filePath: '2024/09/13/A.HEIC', filename: 'A.HEIC', dateTaken: '2024-09-13T00:40:28.000Z' },
    ]
    seedLegacyDb({ dbPath, assets, ftsVersion: FTS_SCHEMA_VERSION })

    overridePathsForTest({ dbPath })
    const firstRead = getDb().prepare(`SELECT id, taken_at_local FROM assets`).all() as {
      id: number
      taken_at_local: string
    }[]
    assert.ok(hasTimezoneOffset(firstRead[0].taken_at_local), '首次打开应完成迁移')

    // 关掉连接再重新打开 —— 模拟第二次启动（Proxy 会重新走 ensureOpen）
    closeDb()
    const secondRead = getDb().prepare(`SELECT id, taken_at_local FROM assets`).all() as {
      id: number
      taken_at_local: string
    }[]
    assert.deepEqual(secondRead, firstRead, '第二次打开不应产生任何变化（幂等的意义）')

    const mark = getDb().prepare(`SELECT value FROM app_meta WHERE key = 'date_basis'`).get() as {
      value: string
    }
    assert.equal(Number(mark.value), DATE_BASIS_VERSION)
  } finally {
    cleanup(dbPath)
  }
})

test('2026-12-05：启动时为存量行回填 assets.source（icloud / import），且幂等', () => {
  const dbPath = makeTmpDbPath()
  try {
    const assets: SeedAsset[] = [
      {
        id: 1,
        filePath: 'icloud\\2026\\08\\14\\A.HEIC',
        filename: 'A.HEIC',
        dateTaken: '2026-08-14T10:00:00',
      },
      {
        id: 2,
        filePath: 'import\\2026\\08\\14\\B.HEIC',
        filename: 'B.HEIC',
        dateTaken: '2026-08-14T11:00:00',
      },
      // 旧版本直接把文件放在库根：本质仍是 iCloud 下载，不能变成「两边都不算」
      { id: 3, filePath: '2024\\09\\13\\C.HEIC', filename: 'C.HEIC', dateTaken: '2024-09-13T09:00:00' },
    ]
    seedLegacyDb({ dbPath, assets, ftsVersion: FTS_SCHEMA_VERSION })

    const seeded = new Database(dbPath, { readonly: true })
    const before = seeded.prepare(`SELECT source FROM assets ORDER BY id`).all() as {
      source: string | null
    }[]
    seeded.close()
    assert.deepEqual(
      before.map((r) => r.source),
      [null, null, null],
      '前置：迁移前 source 应为 NULL',
    )

    overridePathsForTest({ dbPath })
    const migrated = getDb().prepare(`SELECT source FROM assets ORDER BY id`).all() as {
      source: string | null
    }[]
    assert.deepEqual(
      migrated.map((r) => r.source),
      ['icloud', 'import', 'icloud'],
      '按路径首段回填：import 前缀才是导入，其余算 iCloud',
    )

    // 幂等：再开一次不应改变结果
    closeDb()
    const again = getDb().prepare(`SELECT source FROM assets ORDER BY id`).all() as {
      source: string | null
    }[]
    assert.deepEqual(
      again.map((r) => r.source),
      ['icloud', 'import', 'icloud'],
    )
  } finally {
    cleanup(dbPath)
  }
})

/**
 * 2026-12-05 回归：**缺 source 列的旧库**打开不能崩。
 *
 * 这条用例是用真实事故换来的：来源索引一开始写在 SCHEMA_SQL 里，而 SCHEMA_SQL 是
 * 「建表 + 建索引」一整段 exec。旧库的 `CREATE TABLE IF NOT EXISTS assets` 会被跳过，
 * 表里没有 source 列，紧跟着的 `CREATE INDEX ... ON assets(source, ...)` 直接抛
 * `no such column: source` —— 整段 exec 失败 → 库打不开 → 所有接口 500。
 *
 * 为什么之前的回填用例没抓到：`seedLegacyDb()` 用的是**当前** SCHEMA_SQL，造出来的
 * 「旧库」天生带 source 列，恰好绕过了这个坑。所以这里手写一份旧结构建表 SQL，
 * 明确不带 source 列、也不带来源索引。
 *
 * 断言三件事：能打开、列补上了、索引建上了（漏建索引会让照片墙筛选退化成全表扫）。
 */
test('2026-12-05 回归：缺 source 列的旧库能正常打开，补列后建索引（索引不能写在 SCHEMA_SQL 里）', () => {
  const dbPath = makeTmpDbPath()
  try {
    // 旧结构：2026-12-05 之前的 assets 表（无 source），外加当时已有的三个索引
    const legacySql = `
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
      CREATE INDEX idx_assets_thumb_status ON assets(thumb_status, thumb_ignored);
      CREATE VIRTUAL TABLE assets_fts USING fts5(
        search_text,
        date_taken,
        date_compact,
        tokenize = 'trigram'
      );
    `
    const dateTaken = '2026-08-14T10:00:00+08:00'
    const legacy = new Database(dbPath)
    legacy.exec(legacySql)
    legacy
      .prepare(`INSERT INTO assets (id, file_path, type, filename, date_taken) VALUES (1, ?, 'photo', ?, ?)`)
      .run('icloud\\2026\\08\\14\\A.HEIC', 'A.HEIC', dateTaken)
    legacy
      .prepare(`INSERT INTO assets_fts (rowid, search_text, date_taken, date_compact) VALUES (1, ?, ?, ?)`)
      .run('a.heic', dateTaken, toDateCompact(dateTaken))
    legacy.pragma(`user_version = ${FTS_SCHEMA_VERSION - 1}`)
    legacy.close()

    overridePathsForTest({ dbPath })
    // 关键断言：这一步在修复前会抛 `no such column: source`
    const columns = (getDb().prepare(`PRAGMA table_info(assets)`).all() as { name: string }[]).map(
      (column) => column.name,
    )
    assert.ok(columns.includes('source'), '旧库补列：assets.source 必须存在')

    const indexes = (
      getDb()
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'assets'`)
        .all() as { name: string }[]
    ).map((row) => row.name)
    assert.ok(indexes.includes('idx_assets_source_date'), '补列后必须建上来源索引，否则筛选退化为全表扫')

    const row = getDb().prepare(`SELECT source FROM assets WHERE id = 1`).get() as { source: string | null }
    assert.equal(row.source, 'icloud', '回填口径：非 import 首段一律算 icloud')
  } finally {
    cleanup(dbPath)
  }
})
