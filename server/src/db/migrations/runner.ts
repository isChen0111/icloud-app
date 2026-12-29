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

/**
 * 库的 schema 版本低于本程序最低兼容版本（或没有迁移账本的远古库）。
 *
 * 基线折叠后，早于最低兼容线的迁移步骤不再随代码携带；这类旧库无法保证
 * 自动升级到与全新库同构，必须明确拒绝启动，而不是把它当成全新库静默建表。
 */
export class UnsupportedSchemaVersionError extends Error {
  constructor(
    readonly label: string,
    readonly dbVersion: number,
    readonly minSupportedVersion: number,
    readonly legacyWithoutLedger = false,
  ) {
    const reason = legacyWithoutLedger
      ? '没有迁移账本'
      : `schema 版本 v${dbVersion} 低于最低兼容版本 v${minSupportedVersion}`
    super(`${label} ${reason}，无法自动升级到当前版本；请恢复 v${minSupportedVersion} 或更新的备份后再启动`)
    this.name = 'UnsupportedSchemaVersionError'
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

/**
 * 折叠后的迁移方案：一个「最终基线快照」+ 基线之后的追加迁移。
 *
 * 旧版本数据库的迁移链（如 meta v1~v13 / library v1~v10）在发布前折叠进基线：
 *  - 全新库（from=0）只执行基线一次并只记一行账，不再重放整条历史链；
 *  - 兼容范围内的旧库（from >= minSupportedVersion）直接执行基线收敛到最终结构
 *    （基线实现必须幂等，且能处理范围内所有旧版本）；
 *  - 早于最低兼容版本的旧库、以及没有账本但已有业务表的远古库，明确拒绝启动；
 *  - 基线之后的新迁移放在 migrations 里，版本号从 baseline.version + 1 连续递增。
 *
 * 旧账本里的 1..N 历史记录不修改也不删除；升级时只追加基线版本这一行。因此
 * 折叠后的账本允许出现「老库 1..11,14」「新库 14」这类行号，MAX(version) 仍是
 * 唯一的当前版本事实源。
 */
export interface MigrationPlan {
  /** 最终基线快照：version 为当前最新版，up 必须对全新库和兼容范围内的旧库都成立 */
  baseline: Migration
  /** 基线之后追加的迁移，version 必须从 baseline.version + 1 连续递增 */
  migrations: Migration[]
  /** 最低兼容的旧库 schema 版本（低于它拒绝启动） */
  minSupportedVersion: number
  /**
   * from=0 时判断是否其实是「没有账本但已有业务表」的远古库。
   * 命中即拒绝启动，避免把旧表误当全新库建表后静默缺列。
   */
  detectLegacyWithoutLedger?: (db: Database.Database) => boolean
}

function assertBaselinePlanValid(plan: MigrationPlan): void {
  const { baseline, minSupportedVersion } = plan
  if (!Number.isInteger(minSupportedVersion) || minSupportedVersion < 1) {
    throw new Error('迁移方案定义非法：minSupportedVersion 必须是正整数')
  }
  if (!Number.isInteger(baseline.version) || baseline.version <= minSupportedVersion) {
    throw new Error(
      `迁移方案定义非法：基线版本 v${baseline.version} 必须高于最低兼容版本 v${minSupportedVersion}`,
    )
  }
  if (!baseline.name) throw new Error(`迁移方案定义非法：基线 v${baseline.version} 缺少 name`)
  plan.migrations.forEach((migration, index) => {
    const expected = baseline.version + index + 1
    if (migration.version !== expected) {
      throw new Error(
        `迁移方案定义非法：基线后的第 ${index + 1} 条迁移版本号是 v${migration.version}，应为 v${expected}（版本必须连续递增）`,
      )
    }
    if (!migration.name) throw new Error(`迁移方案定义非法：v${migration.version} 缺少 name`)
  })
}

/**
 * 按折叠后的迁移方案初始化或升级数据库。
 *
 * 与 `runMigrations`（保留给历史迁移链与测试夹具）的区别：新库从基线直接起步，
 * 不再逐条执行被折叠的历史迁移；兼容旧库直接以基线快照收敛。
 */
export function runBaselineMigrations(
  db: Database.Database,
  plan: MigrationPlan,
  label: string,
): MigrationReport {
  assertBaselinePlanValid(plan)
  db.exec(LEDGER_DDL)

  const from = currentSchemaVersion(db)
  const latest = plan.baseline.version + plan.migrations.length
  if (from > latest) throw new SchemaTooNewError(label, from, latest)

  if (from === 0) {
    if (plan.detectLegacyWithoutLedger?.(db)) {
      throw new UnsupportedSchemaVersionError(label, 0, plan.minSupportedVersion, true)
    }
  } else if (from < plan.minSupportedVersion) {
    throw new UnsupportedSchemaVersionError(label, from, plan.minSupportedVersion)
  }

  const toRun: Migration[] = []
  if (from === 0 || from < plan.baseline.version) toRun.push(plan.baseline)
  for (const migration of plan.migrations) {
    if (migration.version > from) toRun.push(migration)
  }

  const applied: number[] = []
  const record = db.prepare(`INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)`)
  for (const migration of toRun) {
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
