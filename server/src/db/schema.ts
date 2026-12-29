/**
 * 数据库 Schema（SQLite / better-sqlite3）
 *
 * 设计要点：
 * 1. 一张 assets 表存所有媒体资产（照片/视频/实况照片），主资产概念：
 *    - type='photo'  ：普通照片
 *    - type='video'  ：普通视频
 *    - type='live'   ：实况照片（静止帧为主资产，live_video 字段指向配对视频）
 * 2. file_path 为唯一键，支持「增量重扫」——同一路径再次扫描时 UPSERT 更新。
 * 3. thumb_status / detail_status 记录缩略图生成状态；
 *    thumb_error 与 thumb_ignored 支持解释和管理网格预览图失败项。
 */

/**
 * 建表 SQL（幂等：IF NOT EXISTS）
 *
 * 阶段 2-1 起，这份 SQL 是 `LIBRARY_MIGRATIONS` 里 **v1 baseline** 的建表部分
 * （db/libraryMigrations.ts），不再由 db/index.ts 直接 exec。理由：
 * 新库与老库要走的步骤不一样（老库还得补列、回填），这些差异只有放进迁移里
 * 才有地方写清楚「先补列、再建索引用到新列的索引」这个顺序。
 *
 * 注意：这里是历史基线（已落账迁移，不许改）；它只用于测试夹具里的 v1，不再参与正式启动。
 * 当前最新结构以 `libraryMigrations.ts` 的 `LIBRARY_BASELINE_SQL`（v11 基线）为准：
 * 兼容列 `date_taken` 与旧索引已移除，`taken_at_utc` 等日期列均为 NOT NULL。
 * FTS 最终结构也不是下面的 v1 定义，而是由 reconcileFts 按 FTS_SCHEMA_VERSION 重建的 date_local 版。
 */
export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS assets (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,

  -- 相对库根目录的路径，如 "2025/02/17/IMG_1234.HEIC"（唯一键）
  file_path     TEXT UNIQUE NOT NULL,

  -- 主资产类型：photo | video | live
  type          TEXT NOT NULL,

  -- 原文件名（含扩展名）
  filename      TEXT NOT NULL,

  -- 来源子树：icloud（icloudpd 下载）| import（用户导入）
  -- 由 file_path 首段派生，扫描入库时写入，历史行在启动时一次性回填。
  -- 照片墙的「来源筛选」与云端对齐检查（只处理 icloud）都依赖这一列；
  -- 不在查询期用 substr(file_path) 现算，是因为那会让 (source, date_taken) 索引失效。
  source        TEXT,

  -- 拍摄时间（ISO8601）。优先级：EXIF DateTimeOriginal > 目录 YYYY/MM/DD > 文件修改时间
  date_taken    TEXT NOT NULL,

  -- 宽高（像素）。视频为解码后的原始分辨率
  width         INTEGER,
  height        INTEGER,

  -- 视频时长（秒）；照片为 NULL
  duration      REAL,

  -- EXIF 方向（1~8），渲染时前端据此旋转
  orientation   INTEGER DEFAULT 1,

  -- GPS 经纬度（可选）
  gps_lat       REAL,
  gps_lon       REAL,

  -- 实况照片配对视频的相对路径（仅 type='live' 有值）
  live_video    TEXT,

  -- 实况内容标识（UUID）：静止帧写在 Apple MakerNote 0x0011，配对视频写在
  -- com.apple.quicktime.content.identifier，两侧相同即同一张实况。
  -- 用它配对能跨目录、抗改名（文件名方案都做不到）；NULL = 文件里没有该标签。
  content_identifier TEXT,
  -- 本资产配对视频的内容标识（仅 type='live' 有值）。与 live_video 一起参与
  -- 「配对结果是否变化」的判断，否则稳态跳过写库会让 UUID 配对结果无法被重扫修正。
  live_video_cid TEXT,

  -- 视频元数据来源标记（#5）：'ffprobe'（ffprobe 探测）| 'container'（纯 JS box 解析）。
  -- NULL = 非视频或尚未探测。用途：出问题时按来源定位、精确重扫，不用整库重来。
  meta_source    TEXT,

  -- 缩略图生成状态机：pending → done | error
  thumb_status  TEXT DEFAULT 'pending',
  thumb_error   TEXT,
  thumb_ignored INTEGER NOT NULL DEFAULT 0,
  detail_status TEXT DEFAULT 'pending',

  -- 源文件签名（F-03 修复）：扫描时 stat 的 size + mtimeMs（取整）。
  -- 同路径文件被覆盖/内容变化时签名变化 → 删旧缩略图缓存 + thumb_status 置 pending 重新生成。
  file_size     INTEGER,
  file_mtime    INTEGER,

  -- 文件校验和（预留：检测文件变化）
  checksum      TEXT,

  -- 重复标记（3.5-15 补绑去重）：指向「保留的那一条」的 assets.id。
  -- NULL = 正常展示；非 NULL = 已人工确认是重复（补绑 iCloud 后 import/ 里那份
  -- 与 icloud/ 里那份是同一张），照片墙、计数、日期分组、搜索默认排除它。
  -- **只影响展示，不删文件**——解除标记即恢复，《4.6》的「全程不删用户文件」。
  dup_of        INTEGER,

  -- 重复误判标记：1 = 用户看过这一对，判断「不是重复」，以后不再列出来。
  -- 与 dup_of 分开是必须的：前者是「确认重复（隐藏）」，后者是「确认不重复（继续显示）」，
  -- 挤在一列里就没法表达「已看过、但保持原样」。
  dup_ignored   INTEGER NOT NULL DEFAULT 0
);

-- 拍摄时间倒序索引：照片墙按时间倒序分页（核心查询）
CREATE INDEX IF NOT EXISTS idx_assets_date ON assets(date_taken DESC, id DESC);

-- 类型索引：统计照片/视频数量
CREATE INDEX IF NOT EXISTS idx_assets_type ON assets(type);

-- 注意：来源索引 idx_assets_source_date 不写在这里。
-- SCHEMA_SQL 是「建表 + 建索引」一整段 exec，旧库的 CREATE TABLE IF NOT EXISTS 会被跳过，
-- 表里还没有 source 列，这条索引会让整段 SQL 抛 no such column，库直接打不开（所有接口 500）。
-- 所以它统一在「补列之后」创建（db/libraryMigrations.ts 的 createDependentIndexes）。

-- 缩略图失败计数索引：/api/stats 要按 thumb_status='error' 分组统计
-- 「未忽略 / 已忽略」两个数。旧实现是两条各自的 COUNT(*)，assets 表没有
-- thumb_status 索引 → 每次请求两次全表扫描（2 万行 × 每 1.5 秒一次）。
-- 复合索引让合并后的 GROUP BY 走覆盖索引，不再回表。
CREATE INDEX IF NOT EXISTS idx_assets_thumb_status ON assets(thumb_status, thumb_ignored);

-- ============ FTS5 全文搜索（P2 落地） ============
-- 用 trigram（3 字符滑动窗口）分词器：支持「任意子串」匹配，等于把 LIKE '%xx%' 变成走索引。
-- 为什么不用默认 unicode61？它按单词切 token，"IMG_9188" 会被切成 "IMG"、"9188"，
-- 用户搜 "9188" 或 "918" 这种中间片段就命中不了；trigram 能命中任意 3+ 字符片段。
-- 三列都索引：
--   search_text  小写文件名（搜索不区分大小写）
--   date_taken   原始 ISO 时间，支持搜 "2024-09"（清洗后按 2024 宽匹配）
--   date_compact 去标点紧凑日期 "2024-09-13T08:40:28" → "20240913T084028"，支持搜 "202409"
-- rowid 与 assets.id 对齐（显式指定），便于 join 与按 id 同步。
-- 注意：FTS5 虚拟表不支持 ALTER 加列，schema 变更只能重建；
-- 用 CREATE VIRTUAL TABLE IF NOT EXISTS（首次建库创建，之后幂等），
-- 结构版本由 PRAGMA user_version 控制：版本不符才 DROP+CREATE 全量重建（db/fts.ts 的 reconcileFts），
-- 正常启动零重建（修复审查 F-06：不再每次启动 DROP+CREATE → 必触发全量回填）。
CREATE VIRTUAL TABLE IF NOT EXISTS assets_fts USING fts5(
  search_text,
  date_taken,
  date_compact,
  tokenize = 'trigram'
);

-- ============ 应用级键值记录 ============
-- 与 PRAGMA user_version 分开：user_version 已被 FTS 结构版本占用（见 FTS_SCHEMA_VERSION），
-- 再往里塞别的迁移标记会互相踩。这里按 key 各存一个版本，各迁移独立推进。
CREATE TABLE IF NOT EXISTS app_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`

/**
 * FTS5 表结构版本（修复审查 F-06）：
 * 列定义（search_text / date_local / date_compact / tokenize）变更时必须 bump 此值，
 * db/index.ts 启动时用 PRAGMA user_version 对比：不一致才 DROP+CREATE + 全量回填，
 * 一致时只按行数差做回填（新增资产场景），正常启动零重建。
 */
export const FTS_SCHEMA_VERSION = 4
// v3（R-26，2026-10-28）：date_compact 生成方式统一（扫描入库保留 T、启动回填却删掉了 T，
// 同一资产两种索引表示，搜 "20240913T0840" 与 "202409130840" 命中不一致）。
// 列结构没变，但需要一次全量回填把历史行修正成同一表示，故 bump 触发重建。
// v4（2026-12-17）：主表 v10 移除 `date_taken`，FTS 日期列同步改名 `date_local`，
// 回填充当改读 `assets.taken_at_local`；bump 触发一次性 DROP+CREATE+全量回填。
// 注：上面 SCHEMA_SQL 里的 FTS 定义属于 v1 历史基线，最终结构由 reconcileFts 按本版本重建。

/**
 * 日期基准迁移版本（R-08，2026-10-28）：记录在 `app_meta` 表的 `date_basis` 键下。
 *
 * v1：把 `assets.date_taken` 统一成「本地时间 + 偏移」表示（如 `2026-10-25T16:47:15+08:00`）。
 * 迁移前同一列混着 UTC（`...Z`，EXIF 路径）与 `+08:00`（目录兜底路径）两种基准，
 * 导致 ① `ORDER BY date_taken` 字符串比较错位、② `substr(date_taken,1,7)` 按月分组切到 UTC 月份。
 *
 * 不用 PRAGMA user_version：那个已被 FTS_SCHEMA_VERSION 占用，两个迁移会互相覆盖版本号。
 */
export const DATE_BASIS_VERSION = 1
