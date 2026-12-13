/**
 * 数据库连接（better-sqlite3 单例）
 *
 * better-sqlite3 是同步 API：简单、快、无回调地狱。
 * 1.2 万行级别的查询都是毫秒级，完全够用。
 * 注意：better-sqlite3 的 WAL 模式让读写并发更稳。
 *
 * 阶段 2-1 起，schema 的演进全部交给版本化迁移（db/libraryMigrations.ts）：
 * 这里只负责「开连接 → 设 PRAGMA → 跑迁移 → 核对 FTS 索引」，不再内联任何 ALTER，
 * 也不再需要「补列之后才能建索引」那种顺序知识——顺序写在迁移里。
 */
import Database from 'better-sqlite3'
import fs from 'node:fs'
import path from 'node:path'
import { libraryPaths } from '../core/libraryRuntime.js'
import { initializeLibraryDb } from './libraryMigrations.js'

let _real: Database.Database | null = null
let _realPath: string | null = null

/** 关闭当前数据库连接（切库前调用） */
export function closeDb(): void {
  if (_real) {
    try {
      _real.close()
    } catch {
      // 连接已关闭等场景忽略
    }
    _real = null
    _realPath = null
  }
}

/**
 * 打开（或复用）与「当前库 dbPath」对应的真实连接，并完成建表/迁移初始化。
 *
 * 路径取自 `core/libraryRuntime.ts`（阶段 3-3）：改造前读 config.dbPath，
 * 而 config 现在只是投影，这里直接问运行时，逻辑上少绕一层。
 */
function ensureOpen(): Database.Database {
  const dbPath = libraryPaths().dbPath
  if (_real && _realPath === dbPath) return _real
  if (_real) {
    try {
      _real.close()
    } catch {
      // ignore
    }
    _real = null
    _realPath = null
  }

  // 确保 cache 目录存在（数据库与缩略图缓存同目录）
  fs.mkdirSync(path.dirname(dbPath), { recursive: true })

  const db = new Database(dbPath)
  db.pragma('journal_mode = WAL') // WAL：读不阻塞写，滚动浏览时缩略图生成不影响查询
  db.pragma('synchronous = NORMAL') // 平衡持久性与性能

  // 版本化迁移 + FTS 核对（内容与顺序见 db/libraryMigrations.ts）
  initializeLibraryDb(db)

  _real = db
  _realPath = dbPath
  return db
}

/**
 * 稳定代理（切库零改动关键）：
 * 现有路由在 register 时持有 getDb() 的引用（如 const db = getDb()），
 * 切库后旧引用必须仍然可用且指向新库。这里返回一个永不失效的 Proxy，
 * 每次属性访问动态转发到"当前激活库"的真实连接——路由代码一行不用改。
 */
const proxy = new Proxy({} as Database.Database, {
  get(_target, prop) {
    const real = ensureOpen()
    const value = (real as unknown as Record<string, unknown>)[prop as string]
    return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(real) : value
  },
})

/** 获取数据库实例（首次调用时自动建库 + 建表） */
export function getDb(): Database.Database {
  return proxy
}

/** 资产行类型（与 assets 表字段一一对应） */
export interface AssetRow {
  id: number
  file_path: string
  type: 'photo' | 'video' | 'live'
  filename: string
  date_taken: string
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
