/**
 * 库连接池（阶段 3.5-B）
 *
 * 改造前：`db/index.ts` 只有**一个**真实连接 + 一个永不失效的 Proxy。
 * 那套设计的前提是「同一时刻只服务一个库」，Proxy 每次属性访问都转发到
 * 「当前激活库」的真实连接，所以切库时路由持有的旧引用自动跟随。
 *
 * 多用户之后这个前提不成立了：A 在看库 1、B 在看库 2，两条请求同时在飞。
 * 单连接会让后到的那条把连接重开到自己的库上，前一条的后续查询直接落到**别人的库**里——
 * 这不是报错，是静默串台（查到的行 id 恰好存在就返回别人的照片）。
 *
 * 所以这里按 `dbPath` 池化：一个库一个连接，谁用谁取。`getDb()` 仍保留原名与 Proxy 语义，
 * 只是「取哪个库」改为由 `libraryPaths()` 决定，而它在请求期已被作用域覆盖
 * （见 `core/libraryRuntime.ts`）——路由代码一行不用改。
 *
 * 为什么不是无限池：better-sqlite3 每个连接都有文件句柄与页缓存，几十个库同时挂着没有意义
 * （家庭场景最多几个库）。这里做 LRU，默认 6 个：当前库 + 5 个「最近看过的库」，
 * 正常使用几乎不会触发淘汰；真触发了也只是多一次 open（毫秒级）。
 *
 * 淘汰的一个前提：**不能让仍在使用中的连接被关掉**。better-sqlite3 是同步 API，
 * 单个查询期间不会切走事件循环，所以「正在执行查询时被关」不会发生；
 * 但缓存的 `Statement` 会绑定到具体连接，连接一关就抛 `database is closed`。
 * 因此全项目约定：statement 只在函数内 prepare、不跨请求缓存。
 */
import Database from 'better-sqlite3'
import fs from 'node:fs'
import path from 'node:path'
import { initializeLibraryDb } from '../db/libraryMigrations.js'
import type { LibraryPaths } from './libraryRuntime.js'
import { createLogger } from './logger.js'

const log = createLogger('pool')

/** 同时保持打开的连接上限（含当前库） */
const MAX_OPEN = 6

interface PoolEntry {
  key: string
  db: Database.Database
  /** 逻辑时钟：越大越新。不用 Date.now() 是为了同毫秒内也能定序 */
  tick: number
}

let clock = 0
const entries = new Map<string, PoolEntry>()

/** 连接键：文件路径的规范形式（Windows 上大小写与分隔符都要归一，否则同一库会开出两个连接） */
function keyOf(dbPath: string): string {
  return path.resolve(dbPath).toLowerCase()
}

/** 新开一个连接（含目录创建、PRAGMA、版本化迁移） */
function open(dbPath: string): Database.Database {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true })
  const db = new Database(dbPath)
  db.pragma('journal_mode = WAL') // 读不阻塞写：滚动浏览时缩略图生成不影响查询
  db.pragma('synchronous = NORMAL')
  initializeLibraryDb(db)
  return db
}

/**
 * 取某个库的连接（必要时新开）。
 *
 * 失败时**不缓存失败**：库目录被删、文件被占用（Windows EBUSY）都可能在下一刻恢复，
 * 让下次调用重新尝试，比留一个「永久坏掉」的条目好。
 */
export function dbFor(paths: LibraryPaths): Database.Database {
  const key = keyOf(paths.dbPath)
  const hit = entries.get(key)
  if (hit) {
    hit.tick = ++clock
    return hit.db
  }

  const db = open(paths.dbPath)
  entries.set(key, { key, db, tick: ++clock })
  evictIfNeeded(key)
  return db
}

/** 超过上限就关最久未用的（绝不动刚取到的那一个） */
function evictIfNeeded(keepKey: string): void {
  while (entries.size > MAX_OPEN) {
    let victim: PoolEntry | null = null
    for (const e of entries.values()) {
      if (e.key === keepKey) continue
      if (!victim || e.tick < victim.tick) victim = e
    }
    if (!victim) return
    closeEntry(victim)
    entries.delete(victim.key)
    log.info(`[pool] 回收连接 ${victim.key}（已打开 ${entries.size} 个）`)
  }
}

function closeEntry(e: PoolEntry): void {
  try {
    e.db.close()
  } catch {
    // 已关闭 / 关闭时仍有事务：忽略，文件句柄由进程回收
  }
}

/**
 * 关闭连接。
 *
 * @param dbPath 省略 = 关闭全部。切库后调用「旧库那一个」是常态：
 *               `libraries/switchFlow.ts` 先 applyLibrary 再 closeDb，凭参数关旧库不会误关新库
 *               （审查记录过这个顺序坑：不传路径时 closeDb 关的是「新库那个还没打开的连接」）。
 */
export function closePooledDb(dbPath?: string): void {
  if (dbPath === undefined) {
    for (const e of entries.values()) closeEntry(e)
    entries.clear()
    return
  }
  const key = keyOf(dbPath)
  const e = entries.get(key)
  if (!e) return
  closeEntry(e)
  entries.delete(key)
}

/** 当前打开的连接（诊断与测试用；顺序 = 打开顺序） */
export function pooledPaths(): string[] {
  return [...entries.values()].map((e) => e.key)
}
