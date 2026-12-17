/**
 * 数据库连接门面
 *
 * better-sqlite3 是同步 API：简单、快、无回调地狱。1.2 万行级别的查询都是毫秒级，完全够用。
 * WAL 模式让读写并发更稳。
 *
 * 阶段 2-1 起 schema 演进全部交给版本化迁移（`db/libraryMigrations.ts`）：这里只负责
 * 「取连接 → 设 PRAGMA → 跑迁移 → 核对 FTS」，不再内联任何 ALTER。
 *
 * 阶段 3.5-B 起连接改为**按库池化**（`core/runtime-pool.ts`）：
 * 「哪个库」由 `libraryPaths()` 决定，而它在请求期已被请求作用域覆盖（`core/libraryRuntime.ts`）。
 * 于是同一个 `getDb()` 在 A 的请求里是库 1 的连接、在 B 的请求里是库 2 的连接，
 * 两边的查询不会互相顶掉——这是多用户隔离最底层的一环，也是以前「单连接 + 切库重开」
 * 在并发下会静默串台的地方。
 */
import type Database from 'better-sqlite3'
import { libraryPaths } from '../core/libraryRuntime.js'
import { closePooledDb, dbFor } from '../core/runtime-pool.js'

/**
 * 稳定代理（切库零改动关键）。
 *
 * 路由在 register 时就会拿到 `getDb()` 的引用（如 `const db = getDb()`），
 * 切库后这些旧引用必须仍然可用且指向「本次请求该看的库」。
 * Proxy 每次属性访问都重新解析 `libraryPaths()` → `dbFor()`，路由代码一行不用改。
 *
 * 代价：不能缓存 `db.prepare(...)` 的结果跨请求复用（statement 绑在具体连接上，
 * 连接被池子回收后调用会抛 `database is closed`）。全项目约定 statement 只在函数内 prepare。
 */
const proxy = new Proxy({} as Database.Database, {
  get(_target, prop) {
    const real = dbFor(libraryPaths())
    const value = (real as unknown as Record<string, unknown>)[prop as string]
    return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(real) : value
  },
})

/** 获取数据库实例（首次调用时自动开库 + 建表 + 跑迁移） */
export function getDb(): Database.Database {
  return proxy
}

/**
 * 关闭连接。
 *
 * 不带参数 = 关闭**全部**库的连接（CLI 收尾、测试清理这类「整个进程要放开文件」的场景）。
 *
 * 切库/删库不要用它：那时只想关「旧的那一个」，关全部会让另一个用户正在看的库
 * 白白重开一次（能恢复，但会抖）。用 `closeDbFor(paths.dbPath)` 精确指定。
 */
export function closeDb(): void {
  closePooledDb()
}

/** 关闭指定库的连接（切库关旧库、删库关被删库） */
export function closeDbFor(dbPath: string): void {
  closePooledDb(dbPath)
}

/** 资产行类型（与 assets 表字段一一对应） */
export interface AssetRow {
  id: number
  file_path: string
  type: 'photo' | 'video' | 'live'
  filename: string
  taken_at_utc: string
  taken_at_local: string
  width: number | null
  height: number | null
  duration: number | null
  orientation: number | null
  gps_lat: number | null
  gps_lon: number | null
  live_video: string | null
  thumb_status: string
  detail_status: string
}
