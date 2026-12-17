/**
 * 详情大图缓存（thumbs/detail）的统计、淘汰与访问标记。
 *
 * 为什么需要它：
 *   detail 档是「懒生成」的 —— 进过一次详情页就留一张 2560 长边的 WebP，之后不再有谁碰它。
 *   实测 lib1 的 detail 中位 500 KB、平均 660 KB、最大 2.3 MB，占了大头；而它和网格图不同，
 *   没有「会被扫描对账顺手清掉」的机会：资产还在，`cleanOrphanThumbs()` 就不会动它。
 *   长期使用就是只增不减。
 *
 * 为什么判据是 mtime 而不是访问计数：
 *   不需要在 DB 里加列、不需要维护访问日志；删除后 `isCacheUsable()` 自然返回 false，
 *   详情页下一次请求会重新懒生成（HEIC 约 1 秒级），不需要任何回收链。
 *   前提是「打开详情页要刷新 mtime」—— 见 `touchDetailCache()`，由缩略图路由命中缓存时调用。
 *   不刷新的话 mtime 只代表「生成时刻」，一张天天看的旧照片会被误删。
 *
 * 为什么只动 detail：
 *   grid 平均 40 KB（lib1 一万张 412 MB），淘汰后重建要逐张跑 ffmpeg，CPU 成本远高于省下的空间。
 */
import fs from 'node:fs'
import path from 'node:path'
import { libraryPaths } from '../core/libraryRuntime.js'
import { detailCacheDaysOf, listLibraries } from '../db/libraries.js'
import { config } from '../config.js'
import { createLogger } from '../core/logger.js'

const log = createLogger('detail-cache')

/** 只在 WebP 之外多认 jpg——历史上没有过别的格式，但别把目录里的杂物当缓存删掉 */
const CACHE_FILE = /^\d+\.webp$/i

/**
 * 取保留期：显式传入优先，否则读**当前激活库**在 meta.db 里的配置。
 *
 * 为什么不直接用 `config.detailCacheDays`：那是「新库的初始值」，改环境变量不该
 * 悄悄改变已有库的行为。按库取值后，用户在哪个库卡片上改，就只影响那个库。
 */
function resolveRetainDays(explicit?: number): number {
  if (explicit !== undefined) return explicit
  const id = libraryPaths().libraryId
  return id !== null ? detailCacheDaysOf(id) : config.detailCacheDays
}

export function detailCacheDir(cacheDir: string = libraryPaths().cacheDir): string {
  return path.join(cacheDir, 'thumbs', 'detail')
}

export interface DetailCacheStats {
  /** 张数 */
  count: number
  /** 总字节 */
  bytes: number
  /** 保留期（天）；0 表示自动清理已关闭 */
  retainDays: number
}

/** 统计当前库的 detail 缓存（只 stat，不读内容；一万张约几十毫秒） */
export function detailCacheStats(cacheDir: string = libraryPaths().cacheDir): DetailCacheStats {
  const retainDays = resolveRetainDays()
  const dir = detailCacheDir(cacheDir)
  let names: string[]
  try {
    names = fs.readdirSync(dir)
  } catch {
    return { count: 0, bytes: 0, retainDays }
  }
  let count = 0
  let bytes = 0
  for (const name of names) {
    if (!CACHE_FILE.test(name)) continue
    try {
      const st = fs.statSync(path.join(dir, name))
      if (!st.isFile() || st.size <= 0) continue
      count++
      bytes += st.size
    } catch {
      // 并发删除 / ENOENT：跳过即可
    }
  }
  return { count, bytes, retainDays }
}

export interface DetailCacheCleanupResult {
  /** 删掉的张数 */
  removed: number
  /** 释放的字节 */
  freedBytes: number
  /** 删除失败（被占用等）的条数 */
  failed: number
  retainDays: number
}

/**
 * 淘汰超过保留期没被打开过的 detail 图。
 *
 * 返回的 freedBytes 是**按删除前 stat 的大小**累加的，所以即便并发下有文件被重新生成、
 * 也只会偏大一点点，不会虚报成「删了几十 GB」。
 *
 * 传 `retainDays = 0` 时不做任何事：那是「关闭自动清理」，不是一个「删光」的指令 ——
 * 想清空必须由路由层显式拒绝，避免一次配置手误把缓存全清。
 */
export function cleanupDetailCache(
  opts: { retainDays?: number; now?: number; cacheDir?: string } = {},
): DetailCacheCleanupResult {
  const retainDays = resolveRetainDays(opts.retainDays)
  const now = opts.now ?? Date.now()
  const cacheDir = opts.cacheDir ?? libraryPaths().cacheDir
  if (!Number.isFinite(retainDays) || retainDays <= 0) {
    return { removed: 0, freedBytes: 0, failed: 0, retainDays }
  }

  const dir = detailCacheDir(cacheDir)
  const cutoff = now - retainDays * 24 * 60 * 60 * 1000
  let names: string[]
  try {
    names = fs.readdirSync(dir)
  } catch {
    return { removed: 0, freedBytes: 0, failed: 0, retainDays }
  }

  let removed = 0
  let freedBytes = 0
  let failed = 0
  for (const name of names) {
    if (!CACHE_FILE.test(name)) continue
    const file = path.join(dir, name)
    try {
      const st = fs.statSync(file)
      if (!st.isFile() || st.size <= 0) continue
      if (st.mtimeMs > cutoff) continue
      fs.rmSync(file, { force: true })
      removed++
      freedBytes += st.size
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'ENOENT') continue // 已经没了：算清理完成，不计失败
      failed++
    }
  }
  if (removed > 0) {
    log.info(
      `[thumb] 已清理 ${removed} 张详情大图缓存（超过 ${retainDays} 天未打开），释放 ${(freedBytes / 1048576).toFixed(1)} MB`,
    )
  }
  return { removed, freedBytes, failed, retainDays }
}

const DAY_MS = 24 * 60 * 60 * 1000
/** 启动后等的这段时间：避开启动扫描的 IO 高峰，也让前端先把照片墙铺出来 */
const FIRST_RUN_DELAY_MS = 30_000
/** 「刷新 mtime」的最小间隔：同一张图被反复命中（照片墙预取、重开详情）不必每次都写盘 */
const TOUCH_MIN_INTERVAL_MS = 60 * 60 * 1000

/**
 * 刷新 detail 缓存的 mtime，表示「这张最近被打开过」。
 *
 * 只在「命中已有缓存」时调用（见缩略图路由）：生成路径本来就会写文件，mtime 天然是新的。
 *
 * 失败一律忽略：这只影响下一轮淘汰的判断，不能让一次 utimes 失败把图片请求变成 500。
 * 一小时内已经被刷过的就不重复写盘 —— 用户上下翻详情页时会连续命中同一批 id。
 */
export function touchDetailCache(filePath: string, now: number = Date.now()): void {
  try {
    const st = fs.statSync(filePath)
    if (now - st.mtimeMs < TOUCH_MIN_INTERVAL_MS) return
    fs.utimesSync(filePath, new Date(now), new Date(now))
  } catch {
    // ENOENT / EPERM / 只读盘：忽略
  }
}

let timer: NodeJS.Timeout | null = null
let firstTimer: NodeJS.Timeout | null = null

/**
 * 启动周期清理：启动 30 秒后跑一次，之后每 24 小时一次。
 *
 * 多库运行时：定时器触发时无请求作用域，遍历 meta.db 里所有库，
 * 各自按自己的 cacheDir 与 detail_cache_days 清理——不再只看「当前激活库」。
 */
export function startDetailCacheScheduler(firstDelayMs: number = FIRST_RUN_DELAY_MS): void {
  stopDetailCacheScheduler()
  const run = (): void => {
    try {
      for (const lib of listLibraries()) {
        cleanupDetailCache({ cacheDir: lib.cache_dir, retainDays: lib.detail_cache_days })
      }
    } catch (err) {
      log.warn('[thumb] 详情缓存清理失败：', (err as Error).message)
    }
  }
  firstTimer = setTimeout(() => {
    firstTimer = null
    run()
    timer = setInterval(run, DAY_MS)
    timer.unref?.()
  }, firstDelayMs)
  firstTimer.unref?.()
}

export function stopDetailCacheScheduler(): void {
  if (firstTimer) clearTimeout(firstTimer)
  if (timer) clearInterval(timer)
  firstTimer = null
  timer = null
}
