/**
 * 应用级注册表（meta.db）的版本化迁移（阶段 2-1）
 *
 * meta.db 很小（几十 KB、几十行），但它是「所有库的目录」：库没了这条记录，
 * 照片还在磁盘上却再也找不回来。所以这里的迁移同样走版本账本，而不是
 * 「打开时看看列在不在」——后者一旦漏判，用户看到的就是「库凭空消失」。
 *
 * 与 library.db 分开两套迁移：两个库的生命周期、备份策略、出错影响面都不一样。
 */
import type Database from 'better-sqlite3'
import { config } from '../config.js'
import { addColumnIfMissing } from './migrations/columns.js'
import {
  runBaselineMigrations,
  type Migration,
  type MigrationPlan,
  type MigrationReport,
} from './migrations/runner.js'

/**
 * 新库的 `detail_cache_days` 初始值：取环境变量 `DETAIL_CACHE_DAYS`（默认 90）。
 *
 * 抽成常量是为了让「建表默认值」和「补列默认值」用同一个数：ALTER TABLE ADD COLUMN
 * 的 DEFAULT 只能是字面量，没法在 SQL 里读 JS 变量。0 是合法值（永不自动清理）。
 */
export const DETAIL_CACHE_DAYS_DEFAULT = Number.isFinite(config.detailCacheDays)
  ? Math.max(0, Math.floor(config.detailCacheDays))
  : 90

/**
 * v1 baseline：建注册表 + 老库补列。
 *
 * `CREATE TABLE IF NOT EXISTS` 对已存在的表什么都不做，所以老库新增的三列
 * 只能靠 ALTER 补；新库在建表时就已包含，ADD COLUMN 分支自然不会执行。
 */
function baseline(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS libraries (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      name          TEXT UNIQUE NOT NULL,
      library_root  TEXT NOT NULL,
      cache_dir     TEXT NOT NULL,
      cookie_dir    TEXT NOT NULL,
      account       TEXT,
      auth_status   TEXT NOT NULL DEFAULT 'none',
      last_sync_at  TEXT,
      created_at    TEXT NOT NULL,
      active        INTEGER NOT NULL DEFAULT 0,
      until_found   INTEGER NOT NULL DEFAULT 20,
      recent_limit  INTEGER NOT NULL DEFAULT 0,
      detail_cache_days INTEGER NOT NULL DEFAULT 90
    );
  `)
  addColumnIfMissing(db, 'libraries', 'until_found', 'until_found INTEGER NOT NULL DEFAULT 20')
  addColumnIfMissing(db, 'libraries', 'recent_limit', 'recent_limit INTEGER NOT NULL DEFAULT 0')
  // 详情大图缓存的保留期（天，0 = 永不自动清理）。
  // 默认值取建表那一刻的 config.detailCacheDays（可由 DETAIL_CACHE_DAYS 覆盖），
  // 之后以列值为准：环境变量只管「新库的初始值」，不再决定运行期行为。
  addColumnIfMissing(
    db,
    'libraries',
    'detail_cache_days',
    `detail_cache_days INTEGER NOT NULL DEFAULT ${DETAIL_CACHE_DAYS_DEFAULT}`,
  )
}

/**
 * v2（阶段 3.5-A）：用户 / 会话 / 库成员三张表 + `libraries.owner_user_id` + 每用户库名唯一。
 *
 * 为什么要**重建** libraries 表：SQLite 删不掉列级约束。v1 的 `name TEXT UNIQUE` 是
 * 全局唯一，而多用户下每个人都会有一个「我的相册」——全局唯一会直接挡住第二个用户建库。
 * 换成 `UNIQUE(owner_user_id, name)` 只能走 12 步 ALTER 的标准重建（建新表 → 拷数据 →
 * 删旧表 → 改名）。这张表最多几十行，重建代价可以忽略，风险在于「拷漏一列」会静默丢配置，
 * 所以下面列名逐个写全、不用 `SELECT *`。
 *
 * 顺序刻意如此：先重建 libraries（此刻还没有任何表引用它），再建 library_members。
 * 反过来会在 DROP TABLE libraries 之后留下一张外键指向不存在表的子表。
 *
 * 归属回填**不在这条迁移里**：执行迁移时 users 还是空表，没有「谁」可以回填。
 * 由 `core/registry/bootstrap.ts` 建出首个 owner 后统一认领（adoptOrphanLibraries），
 * 那里还能把「认领了哪几个库」写进日志——迁移里做不到这件事。
 */
function usersAndMembers(db: Database.Database): void {
  db.exec(`
    CREATE TABLE libraries_v2 (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      name          TEXT NOT NULL,
      library_root  TEXT NOT NULL,
      cache_dir     TEXT NOT NULL,
      cookie_dir    TEXT NOT NULL,
      account       TEXT,
      auth_status   TEXT NOT NULL DEFAULT 'none',
      last_sync_at  TEXT,
      created_at    TEXT NOT NULL,
      active        INTEGER NOT NULL DEFAULT 0,
      until_found   INTEGER NOT NULL DEFAULT 20,
      recent_limit  INTEGER NOT NULL DEFAULT 0,
      detail_cache_days INTEGER NOT NULL DEFAULT 90,
      owner_user_id INTEGER
    );

    INSERT INTO libraries_v2
      (id, name, library_root, cache_dir, cookie_dir, account, auth_status, last_sync_at,
       created_at, active, until_found, recent_limit, detail_cache_days)
    SELECT
       id, name, library_root, cache_dir, cookie_dir, account, auth_status, last_sync_at,
       created_at, active, until_found, recent_limit, detail_cache_days
    FROM libraries;

    DROP TABLE libraries;
    ALTER TABLE libraries_v2 RENAME TO libraries;

    -- 每用户之内库名唯一。owner 为 NULL（尚未认领的历史行）时 SQLite 视 NULL 互不相等，
    -- 于是「多个孤儿同名」不会被拦——认领之后才有意义，认领时会一并处理重名。
    CREATE UNIQUE INDEX idx_libraries_owner_name ON libraries(owner_user_id, name);

    -- 用户：登录名大小写不敏感唯一（Apple ID 那套教训：邮箱大小写不同是同一个账号）
    CREATE TABLE users (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      username      TEXT NOT NULL,
      display_name  TEXT,
      password_hash TEXT,
      role          TEXT NOT NULL DEFAULT 'member',
      created_at    TEXT NOT NULL,
      last_login_at TEXT
    );
    CREATE UNIQUE INDEX idx_users_username ON users(lower(username));

    -- 会话：只存 token 的 sha256，明文只活在前端 cookie 里。
    -- 数据库文件就在本机磁盘上，泄漏时明文 token 等于把所有人的已登录状态一起送出去。
    CREATE TABLE sessions (
      token_hash   TEXT PRIMARY KEY,
      user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at   TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      expires_at   TEXT NOT NULL,
      user_agent   TEXT
    );
    CREATE INDEX idx_sessions_user ON sessions(user_id);

    -- 库成员：谁能看谁的库。role='owner' 是建库人（可写可删），'member' 只能读
    CREATE TABLE library_members (
      library_id INTEGER NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
      user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      role       TEXT NOT NULL DEFAULT 'member',
      created_at TEXT NOT NULL,
      PRIMARY KEY (library_id, user_id)
    );
    CREATE INDEX idx_library_members_user ON library_members(user_id);
  `)
}

/**
 * v3（阶段 3.5-B）：审计日志。
 *
 * 只落 meta.db，不落各库的 library.db：审计要回答的是「谁、在什么时候、动了哪个库」，
 * 这个问题的范围**跨库**；写进各库自己那份的话，删掉一个库就把「谁删的」一起删了。
 *
 * 刻意不建外键：`user_id` / `library_id` 都可能是「曾经存在、后来被删」的对象。
 * 审计的意义恰恰在于记录已经消失的东西，外键 CASCADE 会把最该留下的几行带走。
 * 因此这两列是裸整数，展示时按「当时的用户名/库名」从快照列读（下面两列）。
 *
 * 用户名与库名都存**快照**（`username` / `library_name`），不只是 id：
 * 用户改名或库被删之后，光有 id 就还原不出「当时是谁动了什么」。
 */
function auditLog(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS audit_log (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      at           TEXT NOT NULL,
      user_id      INTEGER,
      username     TEXT,
      library_id   INTEGER,
      library_name TEXT,
      action       TEXT NOT NULL,
      method       TEXT NOT NULL,
      path         TEXT NOT NULL,
      status       INTEGER NOT NULL,
      ip           TEXT
    );
    CREATE INDEX idx_audit_at ON audit_log(at);
    CREATE INDEX idx_audit_library ON audit_log(library_id, at);
  `)
}

/**
 * v4：唯一超管 + 单会话。
 *
 * 为什么 `role` 必须删而不是留着不用：`users.role` 的 `'owner'` 与
 * `libraries.owner_user_id` 的「库主人」完全同名但含义不同，是全库最容易读错的一处。
 * 留着它，后来人一定会当成「库主人」去用。
 *
 * 为什么唯一性放到索引上：`is_super` 上的**部分唯一索引**让「两条超管」在写入时就失败。
 * 业务层「先查一遍有没有超管」的写法，在多入口（建号、改角色、直接改库）下迟早漏一处，
 * 而漏掉的后果是「谁是超管」变得不确定——权限判断正是从这里开始不可信的。
 *
 * 单会话同理：`UNIQUE(user_id)` 让「同一用户两条会话」在表上不可能存在，
 * 而不是依赖每个调用点记得先清理。
 */
function singleSuperSession(db: Database.Database): void {
  addColumnIfMissing(db, 'users', 'is_super', 'is_super INTEGER NOT NULL DEFAULT 0')

  // 选一个现有 owner 当唯一超管：取最早创建的那个（id 最小），确定的规则胜过多数规则
  db.exec(`
    UPDATE users SET is_super = 1
      WHERE id = (SELECT id FROM users WHERE role = 'owner' ORDER BY id ASC LIMIT 1);
    UPDATE users SET is_super = 1
      WHERE id = (SELECT MIN(id) FROM users) AND NOT EXISTS (SELECT 1 FROM users WHERE is_super = 1);
  `)

  // role 无索引、无触发器引用，SQLite 3.35+ 可直接删列（本项目 3.53）
  db.exec(`ALTER TABLE users DROP COLUMN role`)

  // 部分唯一索引：`is_super = 1` 最多一行。建在 UPDATE 之后——先把历史数据收敛成一条，
  // 否则老库里若真有多条 owner，建索引会当场失败，整个迁移回滚。
  db.exec(`CREATE UNIQUE INDEX idx_users_single_super ON users(is_super) WHERE is_super = 1`)

  // 多会话压缩到「每人最近一条」，否则唯一索引建不上
  db.exec(`
    DELETE FROM sessions WHERE token_hash IN (
      SELECT token_hash FROM (
        SELECT token_hash,
               ROW_NUMBER() OVER (PARTITION BY user_id ORDER BY last_seen_at DESC, rowid DESC) AS rn
        FROM sessions
      ) WHERE rn > 1
    );
    CREATE UNIQUE INDEX idx_sessions_single ON sessions(user_id);
  `)
}

/**
 * v5：删库成员表，owner 变必填。
 *
 * 为什么删表而不是「保留但不写」：`library_members` 与 `libraries.owner_user_id` 是
 * 两套事实源，不变式靠「建库 / 认领成对写」维持。少写一条就出现「库是我的但列表里没有」。
 * 只读共享（`role='member'`）从来没有生产入口，这条分支是死代码。
 *
 * 重建表而不是 `ALTER`：SQLite 不能直接改列的 NOT NULL 约束，唯一路径是建新表搬数据。
 * **必须显式搬 `id`**——`PhotoLib/lib<id>` 与 `cache/lib<id>` 的目录名都由它派生，
 * 让自增重排一次，全部库都会指向错误的目录。
 */
function dropMembersNonNullOwner(db: Database.Database): void {
  // 「有库、但一个用户都没有」是真实存在的升级路径：2026-10 之前的老库只有
  // `libraries`，用户表是 v2 才建的。这类库在 v4 里无事可做（没有 owner 可升），
  // 到这里就没有人能接住这些库——所以先落一个占位超管，`bootstrapSuper` 启动时
  // 会发现已有超管而跳过创建。它的 password_hash 为 NULL，登录不了；
  // 这类机器要用 `npm run admin:reset` 设一个密码才能进门（README「忘记密码」）。
  //
  // 只在「确实有库要归属」时才建：全新安装（0 个库）留给 bootstrap 正常创建，
  // 否则首启日志会少一句「本次新建」，看起来像坏了。
  //
  // 表结构与列名按**当时**（v5）的样子写死：v7 之后这列叫 nickname，但一条已落账的
  // 迁移不能跟着新结构走，否则老机器重跑 v5 会在改名前就找不到 display_name。
  const now = new Date().toISOString()
  db.prepare(
    `INSERT INTO users (username, display_name, password_hash, is_super, created_at)
     SELECT ?, ?, NULL, 1, ?
     WHERE NOT EXISTS (SELECT 1 FROM users)
       AND EXISTS (SELECT 1 FROM libraries)`,
  ).run('admin', '管理员', now)

  db.exec(`
    UPDATE libraries SET owner_user_id = (
      SELECT id FROM users WHERE is_super = 1 ORDER BY id ASC LIMIT 1
    ) WHERE owner_user_id IS NULL;
  `)
  const orphans = db.prepare(`SELECT COUNT(*) AS n FROM libraries WHERE owner_user_id IS NULL`).get() as {
    n: number
  }
  if (orphans.n > 0) {
    throw new Error('libraries.owner_user_id 仍有空值，且没有可用超管——拒绝迁移，先修 users 表')
  }

  // 先删子表：它带 REFERENCES libraries(id) ON DELETE CASCADE，重建 libraries 前必须先清掉引用
  db.exec(`DROP TABLE IF EXISTS library_members`)

  db.exec(`
    CREATE TABLE libraries_v3 (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      name          TEXT NOT NULL,
      library_root  TEXT NOT NULL,
      cache_dir     TEXT NOT NULL,
      cookie_dir    TEXT NOT NULL,
      account       TEXT,
      auth_status   TEXT NOT NULL DEFAULT 'none',
      last_sync_at  TEXT,
      created_at    TEXT NOT NULL,
      active        INTEGER NOT NULL DEFAULT 0,
      until_found   INTEGER NOT NULL DEFAULT 20,
      recent_limit  INTEGER NOT NULL DEFAULT 0,
      detail_cache_days INTEGER NOT NULL DEFAULT 90,
      owner_user_id INTEGER NOT NULL REFERENCES users(id)
    );
    INSERT INTO libraries_v3
      (id, name, library_root, cache_dir, cookie_dir, account, auth_status, last_sync_at,
       created_at, active, until_found, recent_limit, detail_cache_days, owner_user_id)
    SELECT
       id, name, library_root, cache_dir, cookie_dir, account, auth_status, last_sync_at,
       created_at, active, until_found, recent_limit, detail_cache_days, owner_user_id
    FROM libraries;
    DROP TABLE libraries;
    ALTER TABLE libraries_v3 RENAME TO libraries;
    CREATE UNIQUE INDEX idx_libraries_owner_name ON libraries(owner_user_id, name);
  `)
}

/**
 * v6：把 v4 漏掉的唯一超管索引补上（幂等）。
 *
 * 背景是一次真实的踩坑：v4 已经落账之后，我才往 v4 的迁移体里加了
 * `CREATE UNIQUE INDEX idx_users_single_super`——已落账的迁移不会重跑，于是
 * 「先升级的那台」永远缺这个索引，而「全新安装」有它。同一个版本号在两种机器上
 * 产出不同 schema，`is_super` 的唯一性就只在部分机器上成立。
 *
 * 这里的写法与 v4 一字不差，只多 `IF NOT EXISTS`：全新库走到这里空跑，升级库补上。
 * **不要再回头改 v4**——迁移体一旦落账就是历史，改它只会再造一次同样的坑。
 *
 * 建索引前先把「多于一条超管」收敛掉：这种状态正常路径造不出来（v4 的 UPDATE 只会
 * 选出 id 最小那条），但如果谁手工改过库，直接建索引会让迁移抛错、后端起不来。
 * 收敛规则与 v4 一致——id 最小者留下。
 */
function superUniqueIndex(db: Database.Database): void {
  db.exec(`
    UPDATE users SET is_super = 0
      WHERE is_super = 1
        AND id <> (SELECT MIN(id) FROM users WHERE is_super = 1);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_users_single_super
      ON users(is_super) WHERE is_super = 1;
  `)
}

/**
 * v7：`display_name` 改名 `nickname`。
 *
 * 术语一直错位：界面上的「用户名」对应列 `display_name`，而真正登录用的列叫 `username`，
 * 每读一处代码都要先换算一次；下一轮讨论又会被当成新问题提出来。改一次比解释一年便宜。
 *
 * 用 RENAME COLUMN 而不是重建表：SQLite 3.25+ 会连带更新引用它的索引/视图/触发器，
 * v5 重建 libraries 的代价（显式搬 id、重建索引）已经在账上了，不需要再来一次。
 * 幂等：列已经叫 nickname，或表里根本没这列（极端残缺库）时直接跳过。
 */
function renameDisplayNameToNickname(db: Database.Database): void {
  const columns = (db.prepare(`SELECT name FROM pragma_table_info('users')`).all() as { name: string }[]).map(
    (c) => c.name,
  )
  if (columns.includes('nickname') || !columns.includes('display_name')) return
  db.exec(`ALTER TABLE users RENAME COLUMN display_name TO nickname`)
}

/**
 * v8：加 `password_is_default`。
 *
 * 首启从配置写一个初始密码（默认 123456），局域网里谁都猜得到，所以界面要提示「建议修改」。
 * 但库里只有哈希，比不出「现在用的是不是初始密码」，只能显式记一个标记，改密码时清零。
 *
 * 为什么存库而不是前端 localStorage：另一台设备改过密码后，这台机器的提示条要自己消失。
 */
function passwordIsDefaultFlag(db: Database.Database): void {
  addColumnIfMissing(db, 'users', 'password_is_default', 'password_is_default INTEGER NOT NULL DEFAULT 0')
}

/**
 * v9：移除 `libraries.active`（多库运行时架构）。
 *
 * 旧模型只有一个全局激活库，active 是运行语义的一部分；新模型每个库都能被各自 owner
 * 同时访问，活跃库完全由浏览器本地状态决定，不再有机器级「当前库」。保留一列没人读的
 * active 只会误导后来的人以为它仍有语义，所以直接删列（SQLite 3.35+ 支持 DROP COLUMN，
 * 该列上没有索引/触发器引用）。幂等：列不存在时跳过。
 */
function dropLibraryActiveColumn(db: Database.Database): void {
  const columns = (
    db.prepare(`SELECT name FROM pragma_table_info('libraries')`).all() as { name: string }[]
  ).map((c) => c.name)
  if (!columns.includes('active')) return
  db.exec(`ALTER TABLE libraries DROP COLUMN active`)
}

/**
 * v10：同步/导入期间是否暂停目录监听（默认开启）。
 *
 * 已被 ADR-0014 的事件驱动增量登记取代，开关随之删除；这里仅作为历史迁移保留
 * （已落账的迁移不回头改），列本身由 v12 删除。
 */
function pauseWatcherDuringTransfer(db: Database.Database): void {
  addColumnIfMissing(
    db,
    'libraries',
    'pause_watcher_during_transfer',
    'pause_watcher_during_transfer INTEGER NOT NULL DEFAULT 1',
  )
}

/**
 * v11：机器级键值设置表 `app_settings`（性能预设等全局设置）。
 *
 * 只存键值字符串，读取方负责校验值；`performance_preset` 存在这里而不用环境变量，
 * 是因为它需要在设置页运行时切换并跨重启保持，环境变量仍可作为单字段覆盖。
 */
function appSettings(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS app_settings (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `)
}

/**
 * v12：删除 v10 遗留的 `libraries.pause_watcher_during_transfer` 历史列。
 *
 * 目录监听不再因同步/导入暂停（改为常驻并原地切落位采集模式），该列已无人读取；
 * 发布前一次清理干净，避免后来者误以为它仍控制行为。幂等：列不存在时跳过。
 */
function dropPauseWatcherDuringTransferColumn(db: Database.Database): void {
  const columns = (
    db.prepare(`SELECT name FROM pragma_table_info('libraries')`).all() as { name: string }[]
  ).map((c) => c.name)
  if (!columns.includes('pause_watcher_during_transfer')) return
  db.exec(`ALTER TABLE libraries DROP COLUMN pause_watcher_during_transfer`)
}

/**
 * v13：同步下载子进程运行登记表（防孤儿残留）。
 *
 * 为什么不能只靠进程退出钩子：Windows 上 `tsx watch` 重启子进程走 TerminateProcess，
 * 任何 JS 信号/exit 钩子都不会执行；子进程会被系统接管继续下载，而重启后的进程
 * 对这次下载一无所知——既不能取消它，也会出现「同步中」状态丢失、用户重复发起。
 * 因而在 spawn 成功时把 { library_id, pid, kind } 同步写进 meta.db（跨后端重启保留），
 * 正常退出/取消/删除时按 PID 清除。下次启动若仍看到 running 记录，校验 PID 与命令行
 * 确认是本应用对应库的 icloudpd 后再清理，并把记录标为 interrupted，供界面恢复提示。
 */
function syncRuntime(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sync_runtime (
      library_id INTEGER PRIMARY KEY,
      status     TEXT NOT NULL CHECK(status IN ('running', 'interrupted')),
      pid        INTEGER,
      kind       TEXT NOT NULL,
      started_at TEXT,
      updated_at TEXT NOT NULL
    );
  `)
}

/**
 * 历史迁移链（v1~v13）。
 *
 * 已折叠进 v14 基线，正式启动不再执行它；按「已落账旧迁移不改」约定原样保留，
 * 仅用于测试构造受支持版本（v11/v12/v13）的旧库夹具。
 */
export const META_MIGRATIONS: Migration[] = [
  { version: 1, name: 'baseline', up: baseline },
  { version: 2, name: 'users-sessions-members', up: usersAndMembers },
  { version: 3, name: 'audit-log', up: auditLog },
  { version: 4, name: 'single-super-session', up: singleSuperSession },
  { version: 5, name: 'drop-members-nonnull-owner', up: dropMembersNonNullOwner },
  { version: 6, name: 'super-unique-index', up: superUniqueIndex },
  { version: 7, name: 'rename-display-name-to-nickname', up: renameDisplayNameToNickname },
  { version: 8, name: 'password-is-default-flag', up: passwordIsDefaultFlag },
  { version: 9, name: 'drop-library-active-column', up: dropLibraryActiveColumn },
  { version: 10, name: 'pause-watcher-during-transfer', up: pauseWatcherDuringTransfer },
  { version: 11, name: 'app-settings', up: appSettings },
  { version: 12, name: 'drop-pause-watcher-during-transfer', up: dropPauseWatcherDuringTransferColumn },
  { version: 13, name: 'sync-runtime', up: syncRuntime },
]

/** 折叠后的 meta.db 基线版本（v1~v13 已合并进这一版） */
export const META_BASELINE_VERSION = 14
/** 最低兼容的 meta.db 备份版本：真实每日备份与旧发布包覆盖 v11~v12，更老的不再支持 */
export const META_MIN_COMPATIBLE_VERSION = 11

/**
 * v14 最终基线快照：把 v1~v13 的最终结构一次性建齐。
 *
 * 全新库与 v11/v12/v13 旧库都走这一条（全部 IF NOT EXISTS / 条件删列）：
 *  - 新库直接得到最终表与索引；
 *  - v11 旧库补做 v12 的删 pause_watcher_during_transfer 列、v13 的 sync_runtime 表；
 *  - v12/v13 旧库只补缺的部分，重复执行为空操作。
 */
const META_BASELINE_SQL = `
CREATE TABLE IF NOT EXISTS users (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  username           TEXT NOT NULL,
  nickname           TEXT,
  password_hash      TEXT,
  created_at         TEXT NOT NULL,
  last_login_at      TEXT,
  is_super           INTEGER NOT NULL DEFAULT 0,
  password_is_default INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS libraries (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  name              TEXT NOT NULL,
  library_root      TEXT NOT NULL,
  cache_dir         TEXT NOT NULL,
  cookie_dir        TEXT NOT NULL,
  account           TEXT,
  auth_status       TEXT NOT NULL DEFAULT 'none',
  last_sync_at      TEXT,
  created_at        TEXT NOT NULL,
  until_found       INTEGER NOT NULL DEFAULT 20,
  recent_limit      INTEGER NOT NULL DEFAULT 0,
  detail_cache_days INTEGER NOT NULL DEFAULT 90,
  owner_user_id     INTEGER NOT NULL REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash   TEXT PRIMARY KEY,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at   TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  expires_at   TEXT NOT NULL,
  user_agent   TEXT
);

CREATE TABLE IF NOT EXISTS audit_log (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  at           TEXT NOT NULL,
  user_id      INTEGER,
  username     TEXT,
  library_id   INTEGER,
  library_name TEXT,
  action       TEXT NOT NULL,
  method       TEXT NOT NULL,
  path         TEXT NOT NULL,
  status       INTEGER NOT NULL,
  ip           TEXT
);

CREATE TABLE IF NOT EXISTS app_settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sync_runtime (
  library_id INTEGER PRIMARY KEY,
  status     TEXT NOT NULL CHECK(status IN ('running', 'interrupted')),
  pid        INTEGER,
  kind       TEXT NOT NULL,
  started_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username ON users(lower(username));
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_single_super ON users(is_super) WHERE is_super = 1;
CREATE UNIQUE INDEX IF NOT EXISTS idx_libraries_owner_name ON libraries(owner_user_id, name);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_single ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_audit_at ON audit_log(at);
CREATE INDEX IF NOT EXISTS idx_audit_library ON audit_log(library_id, at);
`

function foldedBaseline(db: Database.Database): void {
  db.exec(META_BASELINE_SQL)
  // v11 旧库还带着 v10 加的 pause_watcher_during_transfer，由基线直接完成 v12 的清理。
  const columns = (
    db.prepare(`SELECT name FROM pragma_table_info('libraries')`).all() as { name: string }[]
  ).map((c) => c.name)
  if (columns.includes('pause_watcher_during_transfer')) {
    db.exec(`ALTER TABLE libraries DROP COLUMN pause_watcher_during_transfer`)
  }
}

/** 正式启动使用的迁移方案：v14 基线 + 之后的追加迁移（当前新增项直接并入基线） */
export const META_MIGRATION_PLAN: MigrationPlan = {
  baseline: { version: META_BASELINE_VERSION, name: 'baseline-v14', up: foldedBaseline },
  migrations: [],
  minSupportedVersion: META_MIN_COMPATIBLE_VERSION,
  detectLegacyWithoutLedger: (db) =>
    ['libraries', 'users', 'sessions', 'audit_log', 'app_settings', 'sync_runtime'].some(
      (table) =>
        db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table) !== undefined,
    ),
}

/** 打开 meta.db 时初始化 schema */
export function initializeMetaDb(db: Database.Database): MigrationReport {
  return runBaselineMigrations(db, META_MIGRATION_PLAN, 'meta.db')
}
