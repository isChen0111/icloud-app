/**
 * 照片库（library.db）的版本化迁移（阶段 2-1）
 *
 * 改造前：`SCHEMA_SQL`（一堆 CREATE ... IF NOT EXISTS）+ `ensureOpen()` 里 8 处
 * `if (!columns.has('x')) ALTER TABLE` + 两段内联数据订正（source 回填、date_taken 基准统一）。
 * 现在收敛成三条有编号、有账本的迁移：
 *
 *   v1 baseline           建表/建索引 + 老库补 8 列（纯结构）
 *   v2 source-backfill    给存量行回填 assets.source（纯数据）
 *   v3 date-basis-unify   date_taken 统一成「本地时间 + 偏移」（纯数据，需重算 FTS）
 *   v4 duplicate-mark     补 assets.dup_of + 重复检测索引（纯结构）
 *   v5 duplicate-ignore   补 assets.dup_ignored（纯结构）
 *   v6 dup-orphan-heal    清掉指向已删除行的 dup_of（纯数据，自愈）
 *
 * 顺序不能换：v3 改了 date_taken，必须由调用方在其后跑 reconcileFts() 重建索引
 * （见 db/fts.ts 的文件头）。
 *
 * 历史背景保留在这里，因为它们是这几条迁移存在的原因：
 *
 * 【为什么来源索引不能写在 SCHEMA_SQL 里】SCHEMA_SQL 是「建表 + 建索引」一整段 exec，
 * 旧库的 CREATE TABLE IF NOT EXISTS 会被跳过，表里没有 source 列，
 * 紧跟着的 CREATE INDEX ... ON assets(source, ...) 直接抛 `no such column: source`，
 * 整段 exec 失败 → 库打不开 → 所有接口 500。所以它必须排在补列之后（见 baseline）。
 *
 * 【实况 UUID 两列为何只加列不回填】升级前入库的行这两列为 NULL，会走
 * 「至少一侧缺 UUID → 文件名兜底」的老路径，与改造前行为一致，没有回归。
 * 将来真要补齐，按 backfill-exif 的做法写独立脚本，不要往扫描流程里塞「跳过 skipWrite」的时间窗。
 */
import type Database from 'better-sqlite3'
import { DATE_BASIS_VERSION, SCHEMA_SQL } from './schema.js'
import { hasTimezoneOffset, toLocalIso } from '../utils/date.js'
import { addColumnIfMissing } from './migrations/columns.js'
import {
  runBaselineMigrations,
  type Migration,
  type MigrationPlan,
  type MigrationReport,
} from './migrations/runner.js'
import { reconcileFts } from './fts.js'
import { createLogger } from '../core/logger.js'

const log = createLogger('db')

/** 老库补齐 assets 新增列。顺序无所谓，都是独立列 */
function addLegacyAssetColumns(db: Database.Database): void {
  addColumnIfMissing(db, 'assets', 'thumb_error', 'thumb_error TEXT')
  addColumnIfMissing(db, 'assets', 'thumb_ignored', 'thumb_ignored INTEGER NOT NULL DEFAULT 0')
  // F-03 修复：源文件签名列（size + mtimeMs）——旧库补齐，新库建表已含
  addColumnIfMissing(db, 'assets', 'file_size', 'file_size INTEGER')
  addColumnIfMissing(db, 'assets', 'file_mtime', 'file_mtime INTEGER')
  addColumnIfMissing(db, 'assets', 'content_identifier', 'content_identifier TEXT')
  addColumnIfMissing(db, 'assets', 'live_video_cid', 'live_video_cid TEXT')
  // 视频元数据来源标记（#5）：'ffprobe' | 'container'，NULL = 非视频或尚未探测
  addColumnIfMissing(db, 'assets', 'meta_source', 'meta_source TEXT')
  addColumnIfMissing(db, 'assets', 'source', 'source TEXT')
  // 3.5-15 补绑去重：指向保留项的行（NULL = 正常展示，见 schema.ts 的列注释）
  addColumnIfMissing(db, 'assets', 'dup_of', 'dup_of INTEGER')
  // 重复误判标记（用户判断「不是重复」，不再列出）
  addColumnIfMissing(db, 'assets', 'dup_ignored', 'dup_ignored INTEGER NOT NULL DEFAULT 0')
  // 日期解析 Phase 1：UTC/本地双时间、偏移、来源与置信度（v8 迁移补齐 + 回填）
  addColumnIfMissing(db, 'assets', 'taken_at_utc', 'taken_at_utc TEXT')
  addColumnIfMissing(db, 'assets', 'taken_at_local', 'taken_at_local TEXT')
  addColumnIfMissing(db, 'assets', 'tz_offset_minutes', 'tz_offset_minutes INTEGER')
  addColumnIfMissing(db, 'assets', 'tz_source', 'tz_source TEXT')
  addColumnIfMissing(db, 'assets', 'date_source', 'date_source TEXT')
  addColumnIfMissing(db, 'assets', 'date_confidence', 'date_confidence TEXT')
  addColumnIfMissing(db, 'assets', 'date_precision', 'date_precision TEXT')
  addColumnIfMissing(db, 'assets', 'date_raw', 'date_raw TEXT')
}

/**
 * 依赖新增列的索引，必须在补列之后建，且**无条件**执行（IF NOT EXISTS）：
 * 不能只在「有行要回填」时建——已经回填过的库再启动就永远补不上索引。
 */
function createDependentIndexes(db: Database.Database): void {
  // 列顺序与核心查询的 ORDER BY 一致（source 等值 + date_taken DESC, id DESC），命中后不再回表排序。
  db.exec(`CREATE INDEX IF NOT EXISTS idx_assets_source_date ON assets(source, date_taken DESC, id DESC)`)
  /**
   * 类型索引：照片墙的「实况 / 视频 / 图片」筛选。
   *
   * 为什么需要它：库里原有一条 `idx_assets_type(type)`，只做等值过滤，排序仍要
   * `USE TEMP B-TREE FOR ORDER BY`——筛「视频」时等于把 3000 行全排一遍才取前 200。
   * 这条把 `date_taken DESC, id DESC` 接在 type 后面，顺序与 ORDER BY 完全一致，
   * 边扫边停。与来源筛选组合时（`source=? AND type=?`），SQLite 会二选一：
   * 走 source 索引按顺序过滤 type，或走 type 索引按顺序过滤 source，两者都不排序。
   */
  db.exec(`CREATE INDEX IF NOT EXISTS idx_assets_type_date ON assets(type, date_taken DESC, id DESC)`)

  /**
   * 重复检测的两个索引（3.5-15）：
   *   - (filename, date_taken)：近似判据的自连接，2 万行时没有索引就是 2 万 × 2 万；
   *   - content_identifier：实况照片的精确判据（UUID 两侧相同即同一张）。
   * 与上面几条同理，必须排在补列之后 —— 老库那一刻还没有 dup_of。
   */
  db.exec(`CREATE INDEX IF NOT EXISTS idx_assets_filename_date ON assets(filename, date_taken)`)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_assets_cid ON assets(content_identifier)`)
  // 照片墙默认排除已标记行（`dup_of IS NULL`），这个索引让过滤变成覆盖扫描而不是全表回表
  db.exec(`CREATE INDEX IF NOT EXISTS idx_assets_dup_of ON assets(dup_of)`)
  // 新日期模型排序索引：跨时区绝对时刻序（date_taken 仍保留兼容语义与旧索引）
  db.exec(`CREATE INDEX IF NOT EXISTS idx_assets_taken_utc ON assets(taken_at_utc DESC, id DESC)`)
}

/**
 * v2：给存量行回填 `assets.source`（icloud / import）。
 *
 * 口径与 `sourceOfRelPath()` 一致：首段是 import 才算导入，其余都算 icloud
 * （旧版本曾把文件直接放在库根，那些本质也是 iCloud 下载）。
 * 只回填 NULL 行：迁移账本已经保证只跑一次，这里的 WHERE 是给「手工改过库」的兜底。
 */
function backfillSource(db: Database.Database): void {
  const missing = (db.prepare(`SELECT COUNT(*) AS c FROM assets WHERE source IS NULL`).get() as { c: number })
    .c
  if (missing === 0) return
  db.prepare(
    `UPDATE assets
     SET source = CASE
       WHEN substr(lower(file_path), 1, 7) IN ('import\\', 'import/') THEN 'import'
       ELSE 'icloud'
     END
     WHERE source IS NULL`,
  ).run()
  log.info(`[db] assets.source 已回填：${missing} 行`)
}

/**
 * v3：把 `assets.date_taken` 统一成「本地时间 + 时区偏移」表示（审查 R-08）。
 *
 * 迁移前同一列混着两种基准：EXIF 路径写 UTC（`2026-10-25T08:47:15.000Z`）、
 * 目录兜底路径写本地零点（`2026-10-24T00:00:00+08:00`）。后果见 utils/date.ts 的 toLocalIso 注释
 * （字符串排序错位 + 按月分组切到 UTC 月份）。
 *
 * 单独一行解析失败（脏数据）时保留原值、不阻断其他行。
 * 改完之后清空 FTS：主表 date_taken 变了，索引里的 date_taken / date_compact 就成了旧基准，
 * 由 reconcileFts() 按「行数不符」分支重建（只维护一条回填路径，避免两份实现走偏）。
 */
function unifyDateBasis(db: Database.Database): void {
  // 账本已保证只跑一次；这个 app_meta 标记是给「改造前就跑过 R-08」的库兜底，
  // 那种库的 date_basis 已是 1，不能重跑（重跑会把已经正确的时间二次换算）。
  const row = db.prepare(`SELECT value FROM app_meta WHERE key = 'date_basis'`).get() as
    { value: string } | undefined
  if (row && Number(row.value) >= DATE_BASIS_VERSION) return

  const assets = db.prepare(`SELECT id, date_taken FROM assets`).all() as { id: number; date_taken: string }[]
  const update = db.prepare(`UPDATE assets SET date_taken = ? WHERE id = ?`)
  const markDone = db.prepare(
    `INSERT INTO app_meta(key, value) VALUES ('date_basis', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  )

  let changed = 0
  for (const asset of assets) {
    if (hasTimezoneOffset(asset.date_taken)) continue
    const parsed = new Date(asset.date_taken)
    const next = Number.isNaN(parsed.getTime()) ? null : toLocalIso(parsed)
    if (!next) continue
    update.run(next, asset.id)
    changed++
  }
  markDone.run(String(DATE_BASIS_VERSION))

  if (changed > 0) {
    db.exec(`DELETE FROM assets_fts`)
    log.info(`[db] date_taken 已统一为本地偏移表示：${changed} 行`)
  }
}

/**
 * 历史迁移链（v1~v10）。
 *
 * 已折叠进 v11 基线，正式启动不再执行它；按「已落账旧迁移不改」约定原样保留，
 * 仅用于测试构造受支持版本（v10）的旧库夹具。
 */
export const LIBRARY_MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'baseline',
    up: (db) => {
      db.exec(SCHEMA_SQL)
      addLegacyAssetColumns(db)
      createDependentIndexes(db)
    },
  },
  { version: 2, name: 'source-backfill', up: backfillSource },
  { version: 3, name: 'date-basis-unify', up: unifyDateBasis },
  /**
   * v4：补 `assets.dup_of` + 重复检测索引（3.5-15）。
   *
   * 纯结构，没有回填：升级前所有行 dup_of 都是 NULL（= 正常展示），与改造前行为一致。
   * 就绪的库第一次打开只是多一次 ALTER + 三条 CREATE INDEX，几毫秒。
   */
  {
    version: 4,
    name: 'duplicate-mark',
    up: (db) => {
      addColumnIfMissing(db, 'assets', 'dup_of', 'dup_of INTEGER')
      createDependentIndexes(db)
    },
  },
  /**
   * v5：补 `assets.dup_ignored`（3.5-15 的「不是重复」）。
   *
   * 【为什么不并回 v4】这条列本来打算和 dup_of 一起放在 v4 里，实际是分两次写的：
   * v4 先落账（真实库 2026-12-13T17:50 已经执行并记账），之后才加上 dup_ignored。
   * 上游 runner.ts 的第一条约定就是「版本号写完不再改」——改掉v4 的迁移体，
   * 已升级的库不会重跑，结果就是**全新库有这一列、升级库没有**，同一份代码面对
   * 两种 schema，查询里一句 `dup_ignored = 0` 就能让接口 500。
   *
   * 所以补版而不是改版。代价是愿意为「差一列」多记一条迁移；收益是账本与磁盘一致。
   * 新增列一律走这个路径，别再回头动已落账的迁移。
   */
  {
    version: 5,
    name: 'duplicate-ignore',
    up: (db) => {
      addColumnIfMissing(db, 'assets', 'dup_ignored', 'dup_ignored INTEGER NOT NULL DEFAULT 0')
    },
  },
  /**
   * v6：清掉指向已不存在行的 `dup_of`（纯数据，自愈）。
   *
   * 背景：v4/v5 刚上线时，删除路径还没有「删行顺手清标记」这条不变量。
   * 当时只要保留项被删（用户手动在资源管理器删文件后扫描对账、或云端对齐清理
   * 掉本地 icloud 副本），被标记的那条就会 `dup_of` 指向一个不存在的 id ——
   * 它既不在照片墙（`dup_of IS NULL` 过滤）、也不在「已处理」列表
   * （`JOIN assets k ON k.id = d.dup_of` 是内连接），变成任何界面都到不了的隐形行。
   *
   * 根治办法在 `deleteAssetById`（删除入口唯一，清标记写在里面）；
   * 这条迁移只负责把**已经**变成幽灵的存量行救回来：把 `dup_of` 置空 = 恢复展示。
   * 幂等：没幽灵行时 changes = 0，什么都不做。
   */
  {
    version: 6,
    name: 'dup-orphan-heal',
    up: (db) => {
      const changed = db
        .prepare(
          `UPDATE assets SET dup_of = NULL
            WHERE dup_of IS NOT NULL AND dup_of NOT IN (SELECT id FROM assets)`,
        )
        .run().changes
      if (changed > 0) log.info(`[db] 恢复 ${changed} 条指向已删除行的重复标记（dup_of 置空）`)
    },
  },
  /**
   * v7：扫描媒体文件清单（size + mtime），用于启动/切库/热监听的增量对账。
   *
   * 清单覆盖库内所有媒体文件（包含挂在 assets.live_video 上的实况伴生视频），
   * 不再只记录主资产路径。旧库升级后清单为空，首次自动扫描会完整探测一次再建立。
   */
  {
    version: 7,
    name: 'media-manifest',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS media_manifest (
          rel_path  TEXT PRIMARY KEY,
          kind      TEXT NOT NULL,
          size      INTEGER NOT NULL,
          mtime_ms  INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_media_manifest_kind ON media_manifest(kind);
      `)
    },
  },
  /**
   * v8：日期解析双时间模型（Phase 1）。
   * 只加列并从旧 date_taken 派生基础字段（legacy/medium），不在升级启动时自动全库重探；
   * 保留 date_taken 作为兼容投影，新扫描/导入同时写入新列。
   */
  {
    version: 8,
    name: 'date-resolution-v2',
    up: (db) => {
      addLegacyAssetColumns(db)
      createDependentIndexes(db)
      // 表达式索引：COALESCE 兼容迁移前/测试夹具里尚未写新列的行，查询必须使用同一表达式才能命中
      db.exec(
        `CREATE INDEX IF NOT EXISTS idx_assets_sort_utc ON assets(COALESCE(taken_at_utc, date_taken) DESC, id DESC)`,
      )
      db.exec(
        `CREATE INDEX IF NOT EXISTS idx_assets_month_local ON assets(COALESCE(taken_at_local, date_taken), COALESCE(taken_at_utc, date_taken) DESC, id DESC)`,
      )
      const rows = db
        .prepare(`SELECT id, date_taken FROM assets WHERE taken_at_utc IS NULL OR taken_at_local IS NULL`)
        .all() as { id: number; date_taken: string | null }[]
      const update = db.prepare(
        `UPDATE assets SET taken_at_utc=?, taken_at_local=?, tz_offset_minutes=?, tz_source=?,
           date_source=?, date_confidence=?, date_precision=?, date_raw=? WHERE id=?`,
      )
      let filled = 0
      for (const r of rows) {
        if (!r.date_taken) continue
        // v8 是历史迁移：老库升级时只从旧 date_taken 派生基础字段（一次性回填 CLI 已退场）。
        // 运行期已不再识别 legacy 来源，这里直接写原始列值即可（真实库升级早已完成）。
        const d = new Date(r.date_taken)
        if (Number.isNaN(d.getTime())) continue
        const local = toLocalIso(d)
        if (!local) continue
        update.run(
          new Date(Math.floor(d.getTime())).toISOString(),
          local,
          -d.getTimezoneOffset(),
          'legacy',
          'legacy',
          'medium',
          'second',
          r.date_taken,
          r.id,
        )
        filled++
      }
      if (filled > 0) log.info(`[db] 日期双时间字段已从旧 date_taken 派生：${filled} 行（legacy/medium）`)
    },
  },
  /**
   * v9：清理日期旧数据兼容结构。
   *
   * v8 的 `idx_assets_sort_utc` / `idx_assets_month_local` 是 `COALESCE(taken_at_*, date_taken)`
   * 表达式索引，只为「未回填行的兼容查询」服务。真实库已完成一次性回填、运行期查询改为直接读
   * `taken_at_utc` / `taken_at_local`，这里删除表达式索引并把排序索引改为直接列索引：
   *   - `idx_assets_sort_utc` 删除：`idx_assets_taken_utc`（v1 起已建）形状完全相同，无需重复；
   *   - `idx_assets_month_local` 改按 `(taken_at_local, taken_at_utc DESC, id DESC)`；
   *   - `idx_assets_source_date` / `idx_assets_type_date` 改按 `taken_at_utc` 排序（照片墙新排序键）。
   */
  {
    version: 9,
    name: 'date-index-cleanup',
    up: (db) => {
      db.exec(`DROP INDEX IF EXISTS idx_assets_sort_utc`)
      db.exec(`DROP INDEX IF EXISTS idx_assets_month_local`)
      db.exec(
        `CREATE INDEX IF NOT EXISTS idx_assets_month_local ON assets(taken_at_local, taken_at_utc DESC, id DESC)`,
      )
      db.exec(`DROP INDEX IF EXISTS idx_assets_source_date`)
      db.exec(
        `CREATE INDEX IF NOT EXISTS idx_assets_source_date ON assets(source, taken_at_utc DESC, id DESC)`,
      )
      db.exec(`DROP INDEX IF EXISTS idx_assets_type_date`)
      db.exec(`CREATE INDEX IF NOT EXISTS idx_assets_type_date ON assets(type, taken_at_utc DESC, id DESC)`)
    },
  },
  /**
   * v10：日期模型收尾——新日期列设为 NOT NULL，移除兼容列 date_taken。
   *
   * SQLite 不能直接给已有列加 NOT NULL 约束，只能重建表：建新表 → 整行拷贝 → 删旧表 →
   * 改名 → 重建全部索引。整个迁移在 runner 的事务里执行，任何一步失败都会回滚。
   * 拷贝前先确认新日期列没有空值，避免 NOT NULL 失败时抛出难懂的 SQLite 约束错误。
   *
   * 兼容列 `date_taken` 从 v8 起只作为旧查询的投影，真实库回填校验已全部通过；
   * 运行期读写已全部切到新列，这里把它从表里真正删掉，避免再出现两套日期字段。
   * 索引同步收尾：删除 `idx_assets_date` 与 `(filename, date_taken)`，改给重复检测建
   * `idx_assets_filename_local ON assets(filename, taken_at_local)`。
   */
  {
    version: 10,
    name: 'date-not-null-drop-legacy',
    up: (db) => {
      const missing = (
        db
          .prepare(
            `SELECT count(*) AS c FROM assets
             WHERE taken_at_utc IS NULL OR taken_at_utc = ''
                OR taken_at_local IS NULL OR taken_at_local = ''
                OR tz_offset_minutes IS NULL
                OR tz_source IS NULL OR tz_source = ''
                OR date_source IS NULL OR date_source = ''
                OR date_confidence IS NULL OR date_confidence = ''
                OR date_precision IS NULL OR date_precision = ''`,
          )
          .get() as { c: number }
      ).c
      if (missing > 0) {
        throw new Error(`[db] v10 中止：仍有 ${missing} 行缺少新日期字段，请先修复日期数据再升级`)
      }

      const total = (db.prepare(`SELECT count(*) AS c FROM assets`).get() as { c: number }).c
      const maxId = (db.prepare(`SELECT COALESCE(MAX(id), 0) AS m FROM assets`).get() as { m: number }).m
      const prevSeqRow = db.prepare(`SELECT seq FROM sqlite_sequence WHERE name = 'assets'`).get() as
        { seq: number } | undefined
      const prevSeq = prevSeqRow?.seq ?? 0

      db.exec(`
        CREATE TABLE assets_v10 (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          file_path TEXT UNIQUE NOT NULL,
          type TEXT NOT NULL,
          filename TEXT NOT NULL,
          width INTEGER,
          height INTEGER,
          duration REAL,
          orientation INTEGER DEFAULT 1,
          gps_lat REAL,
          gps_lon REAL,
          live_video TEXT,
          content_identifier TEXT,
          live_video_cid TEXT,
          meta_source TEXT,
          thumb_status TEXT DEFAULT 'pending',
          thumb_error TEXT,
          thumb_ignored INTEGER NOT NULL DEFAULT 0,
          detail_status TEXT DEFAULT 'pending',
          file_size INTEGER,
          file_mtime INTEGER,
          checksum TEXT,
          source TEXT,
          dup_of INTEGER,
          dup_ignored INTEGER NOT NULL DEFAULT 0,
          taken_at_utc TEXT NOT NULL,
          taken_at_local TEXT NOT NULL,
          tz_offset_minutes INTEGER NOT NULL,
          tz_source TEXT NOT NULL,
          date_source TEXT NOT NULL,
          date_confidence TEXT NOT NULL,
          date_precision TEXT NOT NULL,
          date_raw TEXT
        )
      `)
      const cols = `id, file_path, type, filename, width, height, duration, orientation, gps_lat, gps_lon,
        live_video, content_identifier, live_video_cid, meta_source, thumb_status, thumb_error,
        thumb_ignored, detail_status, file_size, file_mtime, checksum, source, dup_of, dup_ignored,
        taken_at_utc, taken_at_local, tz_offset_minutes, tz_source, date_source, date_confidence,
        date_precision, date_raw`
      db.prepare(`INSERT INTO assets_v10 (${cols}) SELECT ${cols} FROM assets`).run()
      db.exec(`DROP TABLE assets`)
      db.exec(`ALTER TABLE assets_v10 RENAME TO assets`)

      // 表重建后 SQLite 会把自增序号重置为当前最大 id；原表若删过末尾行，seq 可能更大。
      // AUTOINCREMENT 承诺不复用已分配 id（缩略图缓存等可能仍按 id 关联），这里恢复原 seq。
      if (prevSeq > 0) {
        db.prepare(`DELETE FROM sqlite_sequence WHERE name = 'assets'`).run()
        db.prepare(`INSERT INTO sqlite_sequence(name, seq) VALUES ('assets', ?)`).run(
          Math.max(prevSeq, maxId),
        )
      }

      db.exec(`
        CREATE INDEX idx_assets_type ON assets(type);
        CREATE INDEX idx_assets_thumb_status ON assets(thumb_status, thumb_ignored);
        CREATE INDEX idx_assets_taken_utc ON assets(taken_at_utc DESC, id DESC);
        CREATE INDEX idx_assets_month_local ON assets(taken_at_local, taken_at_utc DESC, id DESC);
        CREATE INDEX idx_assets_source_date ON assets(source, taken_at_utc DESC, id DESC);
        CREATE INDEX idx_assets_type_date ON assets(type, taken_at_utc DESC, id DESC);
        CREATE INDEX idx_assets_cid ON assets(content_identifier);
        CREATE INDEX idx_assets_dup_of ON assets(dup_of);
        CREATE INDEX idx_assets_filename_local ON assets(filename, taken_at_local);
      `)
      log.info(`[db] assets 表已重建：新日期列 NOT NULL、移除 date_taken（${total} 行）`)
    },
  },
]

/** 折叠后的 library.db 基线版本（v1~v10 已合并进这一版） */
export const LIBRARY_BASELINE_VERSION = 11
/** 最低兼容的 library.db 备份版本：旧绿色发布包与当前真实库均为 v10 */
export const LIBRARY_MIN_COMPATIBLE_VERSION = 10

/**
 * v11 最终基线快照：把 v1~v10 的最终结构一次性建齐。
 *
 * 全新库与 v10 旧库都走这一条（全部 IF NOT EXISTS）：
 *  - 新库直接得到最终 assets / media_manifest / app_meta 与索引；
 *  - v10 旧库结构已与最终一致，基线只补记版本号，不改数据；
 *  - FTS 结构版本仍由 initializeLibraryDb 里的 reconcileFts 每次启动核对与重建。
 */
const LIBRARY_BASELINE_SQL = `
CREATE TABLE IF NOT EXISTS assets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  file_path TEXT UNIQUE NOT NULL,
  type TEXT NOT NULL,
  filename TEXT NOT NULL,
  width INTEGER,
  height INTEGER,
  duration REAL,
  orientation INTEGER DEFAULT 1,
  gps_lat REAL,
  gps_lon REAL,
  live_video TEXT,
  content_identifier TEXT,
  live_video_cid TEXT,
  meta_source TEXT,
  thumb_status TEXT DEFAULT 'pending',
  thumb_error TEXT,
  thumb_ignored INTEGER NOT NULL DEFAULT 0,
  detail_status TEXT DEFAULT 'pending',
  file_size INTEGER,
  file_mtime INTEGER,
  checksum TEXT,
  source TEXT,
  dup_of INTEGER,
  dup_ignored INTEGER NOT NULL DEFAULT 0,
  taken_at_utc TEXT NOT NULL,
  taken_at_local TEXT NOT NULL,
  tz_offset_minutes INTEGER NOT NULL,
  tz_source TEXT NOT NULL,
  date_source TEXT NOT NULL,
  date_confidence TEXT NOT NULL,
  date_precision TEXT NOT NULL,
  date_raw TEXT
);

CREATE TABLE IF NOT EXISTS media_manifest (
  rel_path  TEXT PRIMARY KEY,
  kind      TEXT NOT NULL,
  size      INTEGER NOT NULL,
  mtime_ms  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS app_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS assets_fts USING fts5(
  search_text,
  date_local,
  date_compact,
  tokenize = 'trigram'
);

CREATE INDEX IF NOT EXISTS idx_assets_type ON assets(type);
CREATE INDEX IF NOT EXISTS idx_assets_thumb_status ON assets(thumb_status, thumb_ignored);
CREATE INDEX IF NOT EXISTS idx_assets_taken_utc ON assets(taken_at_utc DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_assets_month_local ON assets(taken_at_local, taken_at_utc DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_assets_source_date ON assets(source, taken_at_utc DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_assets_type_date ON assets(type, taken_at_utc DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_assets_cid ON assets(content_identifier);
CREATE INDEX IF NOT EXISTS idx_assets_dup_of ON assets(dup_of);
CREATE INDEX IF NOT EXISTS idx_assets_filename_local ON assets(filename, taken_at_local);
CREATE INDEX IF NOT EXISTS idx_media_manifest_kind ON media_manifest(kind);
`

function foldedBaseline(db: Database.Database): void {
  db.exec(LIBRARY_BASELINE_SQL)
}

/** 正式启动使用的迁移方案：v11 基线 + 之后的追加迁移（当前新增项直接并入基线） */
export const LIBRARY_MIGRATION_PLAN: MigrationPlan = {
  baseline: { version: LIBRARY_BASELINE_VERSION, name: 'baseline-v11', up: foldedBaseline },
  migrations: [],
  minSupportedVersion: LIBRARY_MIN_COMPATIBLE_VERSION,
  detectLegacyWithoutLedger: (db) =>
    ['assets', 'media_manifest', 'app_meta', 'assets_fts'].some(
      (table) =>
        db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table) !== undefined,
    ),
}

/**
 * 打开库时初始化 schema：先补齐迁移，再核对 FTS 索引。
 *
 * 两个动作分开是有意的：迁移记账、每条只跑一次；FTS 核对每次启动都做，
 * 因为它维护的是「派生数据是否与主表一致」，而不是「结构是否升级过」。
 */
export function initializeLibraryDb(db: Database.Database): MigrationReport {
  const report = runBaselineMigrations(db, LIBRARY_MIGRATION_PLAN, 'library.db')
  reconcileFts(db)
  return report
}
