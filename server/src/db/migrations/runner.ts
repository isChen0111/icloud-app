/**
 * 版本化迁移执行器（阶段 2-1）
 *
 * 为什么要有它：改造前 schema 的演进方式是「SCHEMA_SQL 里一堆 CREATE ... IF NOT EXISTS
 * + 打开库时 8 处 `if (!columns.has(x)) ALTER TABLE`」。这套写法有三个问题——
 *
 *  1. 没有「现在是第几版」的记录，永远不知道自己还欠哪几步；
 *  2. 每条迁移都是「看列在不在」的推断式，删列/改类型/建约束这类动作根本表达不了；
 *  3. 步骤散在 ensureOpen() 里，加一步要读懂全流程，测一步要跑整条启动链。
 *
 * 现在改成「按版本号顺序执行、执行过的记在账上」：`schema_migrations` 表逐条留痕
 * （版本、名字、执行时间），下次启动只跑账上没有的。
 *
 * 关于账本放哪：原计划记在 `app_meta.schema_version` 这一个键里。实现时改成独立账本表，
 * 原因是单个版本号只能表达「到第几版」，不能表达「哪几条、什么时候执行的」——
 * 出问题要回溯时，一个数字什么都说明不了；而且 `app_meta` 已被 `date_basis` 这类
 * 业务标记占用，混在一起容易出现「谁把谁覆盖了」。账本表每库各一份，互不干扰。
 *
 * 约定：
 *  - 迁移函数**只做 DDL/DML**，不碰 PRAGMA journal_mode 这类不能在事务里执行的语句；
 *  - 每条迁移单独一个事务，失败即回滚 + 不记账（不会留下「跑了一半还记成完成」的库）；
 *  - 版本号从 1 开始、连续、严格递增，写完不再改（改了等于让已升级的库与代码不一致）。
 */
import type Database from 'better-sqlite3'
import { createLogger } from '../../core/logger.js'

const log = createLogger('db')

export interface Migration {
  /** 版本号，从 1 开始连续递增 */
  version: number
  /** 简短名字，进账本，出问题时能看出是哪一步 */
  name: string
  /** 执行内容。抛错即整条回滚 */
  up: (db: Database.Database) => void
}

export interface MigrationReport {
  /** 执行前的库版本（全新库为 0） */
  from: number
  /** 执行后的库版本 */
  to: number
  /** 本次实际执行过的版本号；空数组表示库已是最新 */
  applied: number[]
}

/** 账本表：一条迁移一行。已存在的库第一次跑时自动建出来 */
const LEDGER_DDL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version    INTEGER PRIMARY KEY,
  name       TEXT NOT NULL,
  applied_at TEXT NOT NULL
)`

/**
 * 库的 schema 版本比本程序认识的还新。
 *
 * 只可能来自「用新版跑过一次，又换回旧版代码」。这时候继续启动是危险的：
 * 旧代码不知道新表新列的含义，写进去的数据可能让新版读错。宁可起不来，
 * 也不能让用户以为「降级没问题」。
 */
export class SchemaTooNewError extends Error {
  constructor(
    readonly label: string,
    readonly dbVersion: number,
    readonly codeVersion: number,
  ) {
    super(`${label} 的 schema 版本 v${dbVersion} 高于本程序支持的 v${codeVersion}，请升级程序后再启动`)
    this.name = 'SchemaTooNewError'
  }
}

/** 当前库已执行到第几版；全新库（无账本表）为 0 */
export function currentSchemaVersion(db: Database.Database): number {
  const exists = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'`)
    .get() as { name: string } | undefined
  if (!exists) return 0
  const row = db.prepare(`SELECT MAX(version) AS v FROM schema_migrations`).get() as { v: number | null }
  return row.v ?? 0
}

/**
 * 迁移脚本自身是否合法：版本从 1 开始、连续、严格递增。
 *
 * 这类错误必须**在启动时就炸**，而不是等某个用户升到 v3 时才发现 v2 被跳过——
 * 那时候库里已经有数据，补一条迁移出来也未必能对上。
 */
function assertMigrationsValid(migrations: Migration[]): void {
  migrations.forEach((migration, index) => {
    const expected = index + 1
    if (migration.version !== expected) {
      throw new Error(
        `迁移脚本定义非法：第 ${index + 1} 条的版本号是 v${migration.version}，应为 v${expected}（版本必须从 1 连续递增）`,
      )
    }
    if (!migration.name) throw new Error(`迁移脚本定义非法：v${migration.version} 缺少 name`)
  })
}

/**
 * 按版本号补齐所有未执行的迁移。
 *
 * @param db       已打开的连接（journal_mode 等 PRAGMA 由调用方在此之前设好）
 * @param migrations 该数据库的迁移列表
 * @param label    日志与报错里的库名，如 `library.db` / `meta.db`
 */
export function runMigrations(
  db: Database.Database,
  migrations: Migration[],
  label: string,
): MigrationReport {
  assertMigrationsValid(migrations)
  db.exec(LEDGER_DDL)

  const from = currentSchemaVersion(db)
  const latest = migrations.length
  if (from > latest) throw new SchemaTooNewError(label, from, latest)

  const applied: number[] = []
  const record = db.prepare(`INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)`)
  for (const migration of migrations) {
    if (migration.version <= from) continue
    const run = db.transaction(() => {
      migration.up(db)
      record.run(migration.version, migration.name, new Date().toISOString())
    })
    run()
    applied.push(migration.version)
    log.info(`[db] ${label} 迁移 v${migration.version} ${migration.name} 已执行`)
  }

  return { from, to: currentSchemaVersion(db), applied }
}
