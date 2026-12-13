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
import { runMigrations, type Migration, type MigrationReport } from './migrations/runner.js'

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

export const META_MIGRATIONS: Migration[] = [
  { version: 1, name: 'baseline', up: baseline },
  { version: 2, name: 'users-sessions-members', up: usersAndMembers },
  { version: 3, name: 'audit-log', up: auditLog },
]

/** 打开 meta.db 时初始化 schema */
export function initializeMetaDb(db: Database.Database): MigrationReport {
  return runMigrations(db, META_MIGRATIONS, 'meta.db')
}
