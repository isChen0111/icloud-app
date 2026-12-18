/**
 * 照片库数据版本（持久化在 library.db 的 app_meta 表）。
 *
 * 它回答的问题和扫描轮次完全不同：
 *   - `scanProgress.runId`：每发起一轮扫描就 +1，即使磁盘与数据库完全没变；
 *     「检查过」不等于「数据变了」。
 *   - `dataVersion`：只有资产数据真正发生变化（新增/修正/删除、标记重复、迁移改行）
 *     才 +1，并且**跨重启保持**。
 *
 * 所有下游缓存（体积缓存、库计数缓存、前端照片墙刷新、疑似重复计数）都只认它：
 * 扫描了一遍但没改数据 → 版本没变 → 不乱刷、不重算、不整库重走磁盘。
 */
import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'

export const DATA_VERSION_KEY = 'data_version'

/** dbPath → 最近一次已知版本，避免库列表轮询时反复开只读连接读同一行 */
const versionByPath = new Map<string, number>()

function normalizePathKey(dbPath: string): string {
  const resolved = path.resolve(dbPath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function pathKeyOfDb(db: Database.Database): string | null {
  const name = db.name
  if (!name || name === ':memory:') return null
  return normalizePathKey(name)
}

/** 读当前库的数据版本；尚未初始化/旧库无此键时视为 0 */
export function getDataVersion(db: Database.Database): number {
  try {
    const row = db.prepare(`SELECT value FROM app_meta WHERE key = ?`).get(DATA_VERSION_KEY) as
      { value: string } | undefined
    const version = row ? Number.parseInt(row.value, 10) : 0
    const safe = Number.isFinite(version) && version >= 0 ? version : 0
    const key = pathKeyOfDb(db)
    if (key) versionByPath.set(key, safe)
    return safe
  } catch {
    return 0
  }
}

/**
 * 资产数据发生真实变化时调用：版本 +1（原子 UPDATE，键不存在则插入 1）。
 * 返回递增后的版本；同一个事务内多次 bump 会得到连续版本号。
 */
export function bumpDataVersion(db: Database.Database): number {
  db.exec(`CREATE TABLE IF NOT EXISTS app_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`)
  const info = db
    .prepare(`UPDATE app_meta SET value = CAST(value AS INTEGER) + 1 WHERE key = ?`)
    .run(DATA_VERSION_KEY)
  if (info.changes === 0) {
    db.prepare(`INSERT INTO app_meta (key, value) VALUES (?, '1')`).run(DATA_VERSION_KEY)
  }
  const version = getDataVersion(db)
  const key = pathKeyOfDb(db)
  if (key) versionByPath.set(key, version)
  return version
}

/**
 * 不打开连接读取某库的数据版本（库列表/管理台按 dbPath 取 token 用）。
 * 进程内所有写入都会经 bumpDataVersion 同步这张内存表；冷启动或外部进程
 * （命令行扫描）改过的库，首次会开一次只读连接读取并记住。
 */
export function readDataVersionByPath(dbPath: string): number {
  const key = normalizePathKey(dbPath)
  const cached = versionByPath.get(key)
  if (cached !== undefined) return cached
  if (!fs.existsSync(dbPath)) return 0
  let db: Database.Database | null = null
  try {
    db = new Database(dbPath, { readonly: true })
    const version = getDataVersion(db)
    versionByPath.set(key, version)
    return version
  } catch {
    return 0
  } finally {
    db?.close()
  }
}

/** 库被删除/路径重建时清掉该路径缓存，避免新库沿用旧库的版本号 */
export function invalidateDataVersionCache(dbPath: string): void {
  versionByPath.delete(normalizePathKey(dbPath))
}

/** 测试隔离：模块级缓存清空（不影响数据库里的真实版本） */
export function resetDataVersionCacheForTest(): void {
  versionByPath.clear()
}
