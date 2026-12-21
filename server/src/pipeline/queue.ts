/**
 * 缩略图任务队列（多库 + 弹性共享预算版，2026-12-21）
 *
 * 与旧版的区别：
 *   - **不再有「切库世代作废」**：切库只是前端视图切换，后端不再清队列/关库/停 watcher。
 *     每个任务入队时捕获所属库的 LibraryPaths，执行时用 `runWithLibrary` 绑定该库，
 *     因此任务无论何时被调度都不会串库或被别的库操作作废；
 *   - 全局调度器读取 `resourceProfile` 并经 `resourceScheduler` 共享预算：
 *     交互缩略图最高优先（默认不固定保留，靠优先级拿下一个空位）；后台缩略图与扫描
 *     共用共享弹性池；自适应控制器按事件循环、内存与 CPU 反馈只调整共享池容量；
 *   - 缩略图账本继续按 libraryId 分片。
 */
import { getDb } from '../db/index.js'
import { ensureThumbnail } from './thumbnails.js'
import { ThumbnailScheduler, type ThumbnailQueueMetrics } from './thumbnailScheduler.js'
import { createLogger } from '../core/logger.js'
import { libraryPaths, runWithLibrary, type LibraryPaths } from '../core/libraryRuntime.js'
import { AdaptiveBackgroundController, resourceProfile } from '../core/resources.js'
import { resourceScheduler } from '../core/resourceScheduler.js'

const log = createLogger('queue')

const scheduler = new ThumbnailScheduler({
  concurrency: resourceProfile.thumb.total,
  interactiveReserved: resourceProfile.thumb.interactive,
  backgroundConcurrency: resourceProfile.thumb.backgroundInitial,
  scheduler: resourceScheduler,
})

/** 共享弹性池自适应：只调扫描 + 后台缩略图共用的共享池；交互默认不固定保留，靠优先级插队 */
const adaptiveBackground = new AdaptiveBackgroundController({
  initial: resourceProfile.thumb.backgroundInitial,
  min: resourceProfile.thumb.backgroundMin,
  max: resourceProfile.thumb.backgroundMax,
  onAdjust: (value) => {
    scheduler.setBackgroundConcurrency(value)
    log.info(`[queue] 共享计算池容量调整为 ${value}/${resourceProfile.thumb.backgroundMax}`)
  },
})
adaptiveBackground.start()

/** 供 /api/stats 展示上一次自适应采样与当前共享池额度 */
export function getAdaptiveSnapshot() {
  return {
    ...adaptiveBackground.snapshot(),
    sharedCapacity: scheduler.backgroundLimit,
  }
}

/** 性能预设切换：重设自适应控制器的边界/起始额度并同步共享池（不抢占运行中任务） */
export function reconfigureAdaptiveBackground(
  initial: number,
  min: number,
  max: number,
  now?: number,
): number {
  return adaptiveBackground.reconfigure({ initial, min, max }, now)
}

export interface ThumbnailProgress {
  status: 'idle' | 'preparing' | 'done'
  total: number
  processed: number
  completed: number
  pending: number
  failed: number
}

interface LibraryLedger {
  batchId: number
  progress: ThumbnailProgress
}

function emptyProgress(): ThumbnailProgress {
  return { status: 'idle', total: 0, processed: 0, completed: 0, pending: 0, failed: 0 }
}

/** libraryId → 账本；`null` 键代表无作用域的 CLI/单测默认环境 */
const ledgers = new Map<number | null, LibraryLedger>()

function currentLedgerKey(): number | null {
  return libraryPaths().libraryId
}

function ledgerOf(key: number | null): LibraryLedger {
  let ledger = ledgers.get(key)
  if (!ledger) {
    ledger = { batchId: 0, progress: emptyProgress() }
    ledgers.set(key, ledger)
  }
  return ledger
}

function currentLedger(): LibraryLedger {
  return ledgerOf(currentLedgerKey())
}

interface QueuedEntry {
  ledgerKey: number | null
  ledger: LibraryLedger
  batches: Set<number>
  lib: LibraryPaths
  cancelled: boolean
}

/** 去重键（库标识 + 资产 id + 档位）→ 排队记录 */
const queued = new Map<string, QueuedEntry>()

/** 交互请求（/api/thumb）排队记录：删库/关闭进程时需让它们尽快空转结束，避免悬挂或操作已删除的库 */
interface PendingInteractive {
  ledgerKey: number | null
  cancelled: boolean
}
const pendingInteractive = new Set<PendingInteractive>()

/**
 * 各库真正在执行中的缩略图任务数（不含还在排队、尚未进入任务体的任务）。
 *
 * 为什么删库不能只靠 clearThumbnailQueue：
 *   clearThumbnailQueue 只能让「还没开始」的任务跳过，已经进入 ensureThumbnail 的任务
 *   无法中途打断，它仍会读数据库、写 thumbs 目录。删库若不等这些在途任务结束就关库删目录，
 *   可能撞上 Windows 文件占用导致删除失败，或任务在目录删除后又把缓存目录建回来。
 *   因此单独记在途数，删库在 clearThumbnailQueue 之后等待目标库归零（只等该库，不拖累其他库）。
 */
const activeThumbCounts = new Map<number | null, number>()
const activeThumbWaiters = new Map<number | null, Array<() => void>>()

function beginActiveThumb(libraryId: number | null): void {
  activeThumbCounts.set(libraryId, (activeThumbCounts.get(libraryId) ?? 0) + 1)
}

function endActiveThumb(libraryId: number | null): void {
  const next = Math.max(0, (activeThumbCounts.get(libraryId) ?? 1) - 1)
  if (next > 0) {
    activeThumbCounts.set(libraryId, next)
    return
  }
  activeThumbCounts.delete(libraryId)
  const waiters = activeThumbWaiters.get(libraryId)
  if (waiters) {
    activeThumbWaiters.delete(libraryId)
    for (const resolve of waiters) resolve()
  }
}

/** 等待指定库当前正在执行的缩略图任务全部结束（排队任务不阻塞；没有在途时立即完成） */
export function waitForLibraryThumbnailIdle(libraryId: number | null): Promise<void> {
  if ((activeThumbCounts.get(libraryId) ?? 0) === 0) return Promise.resolve()
  return new Promise<void>((resolve) => {
    const list = activeThumbWaiters.get(libraryId) ?? []
    list.push(resolve)
    activeThumbWaiters.set(libraryId, list)
  })
}

export interface EnqueueItem {
  id: number
  type: 'photo' | 'video' | 'live'
}

/** 从持久化资产状态初始化累计进度；重启服务不会丢失已生成数量 */
export function beginThumbnailBatch(): void {
  const ledger = currentLedger()
  ledger.batchId++
  // 把当前在途任务过继到新批次（否则它们完成时对不上新 batchId，新批次 pending 永不减少）
  for (const entry of queued.values()) {
    if (entry.ledger === ledger) entry.batches.add(ledger.batchId)
  }
  const counts = getDb()
    .prepare(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN thumb_status = 'done' THEN 1 ELSE 0 END) AS completed,
              SUM(CASE WHEN thumb_status = 'pending' THEN 1 ELSE 0 END) AS pending,
              SUM(CASE WHEN thumb_status = 'error' THEN 1 ELSE 0 END) AS allFailed,
              SUM(CASE WHEN thumb_status = 'error' AND thumb_ignored = 0 THEN 1 ELSE 0 END) AS failed
       FROM assets`,
    )
    .get() as {
    total: number
    completed: number | null
    pending: number | null
    allFailed: number | null
    failed: number | null
  }
  const completed = counts.completed ?? 0
  const pending = counts.pending ?? 0
  ledger.progress = {
    status: pending > 0 ? 'preparing' : 'done',
    total: counts.total,
    processed: completed + (counts.allFailed ?? 0),
    completed,
    pending,
    failed: counts.failed ?? 0,
  }
}

/** 新一轮扫描开始时隐藏上一轮的任务进度，直到本轮待处理总量确定 */
export function resetThumbnailProgress(): void {
  const ledger = currentLedger()
  ledger.batchId++
  ledger.progress = emptyProgress()
}

/** 当前库的进度快照 */
export function getThumbnailProgress(): ThumbnailProgress {
  return { ...currentLedger().progress }
}

/** 将浏览页面触发的交互任务放入共享队列，优先级高于后台 */
export function runInteractiveThumbnail<T>(task: () => Promise<T>): Promise<T | null> {
  // 在入队时捕获库作用域：任务真正执行时即使已切到别的库视图，也仍在原库上运行。
  // 切库不再作废任务；只有显式 clearThumbnailQueue(库)（删库/收尾）才让它空转返回 null，
  // 保证排队中的 HTTP 请求不会永久 pending。
  const lib = libraryPaths()
  const pending: PendingInteractive = { ledgerKey: lib.libraryId, cancelled: false }
  pendingInteractive.add(pending)
  let result: T | null = null
  return scheduler
    .submit(async () => {
      if (pending.cancelled) return
      beginActiveThumb(lib.libraryId)
      try {
        result = await runWithLibrary(lib, task)
      } finally {
        endActiveThumb(lib.libraryId)
      }
    }, 'interactive')
    .then(() => (pending.cancelled ? null : result))
    .finally(() => pendingInteractive.delete(pending))
}

/** 提交一个资产的网格缩略图任务（同一库同一资产自动去重） */
export function enqueueAsset(item: EnqueueItem, priority: 'background' | 'user' = 'background'): void {
  const lib = libraryPaths()
  const size = 'grid'
  const ledgerKey = lib.libraryId
  const ledger = ledgerOf(ledgerKey)
  const key = `${ledgerKey ?? 'none'}|${item.id}:${size}`
  const batchId = ledger.batchId
  const existing = queued.get(key)
  if (existing && !existing.cancelled) {
    if (ledger.progress.status === 'preparing') existing.batches.add(batchId)
    return
  }
  const batches = new Set<number>()
  if (ledger.progress.status === 'preparing') batches.add(batchId)
  const entry: QueuedEntry = { ledgerKey, ledger, batches, lib, cancelled: false }
  queued.set(key, entry)

  const job = async () => {
    // 关键：排队期间被 clearThumbnailQueue 取消的条目不能再进入 ensureThumbnail。
    // 之前取消标记只在 .then 里判断（阻止记账），任务体本身照样读库、写缩略图目录，
    // 删库/退出后会出现「已取消任务仍在操作已删除的库」。
    if (entry.cancelled) return
    beginActiveThumb(ledgerKey)
    try {
      const result = await runWithLibrary(lib, () =>
        ensureThumbnail(item.id, size, priority === 'background' ? 'background' : 'interactive'),
      )
      if (entry.cancelled) return
      for (const id of batches) recordThumbnailResult(ledger, id, result !== null)
    } catch (error: unknown) {
      if (!entry.cancelled) {
        for (const id of batches) recordThumbnailResult(ledger, id, false)
        log.error(`[thumb] 生成失败 asset=${item.id} size=${size}:`, error)
      }
    } finally {
      endActiveThumb(ledgerKey)
      if (queued.get(key) === entry) queued.delete(key)
    }
  }

  void scheduler.submit(job, priority === 'user' ? 'interactive' : 'background').catch((error: unknown) => {
    log.error(`[thumb] 队列任务异常 asset=${item.id} size=${size}:`, error)
  })
}

function recordThumbnailResult(ledger: LibraryLedger, batchId: number, succeeded: boolean): void {
  if (batchId !== ledger.batchId || ledger.progress.status !== 'preparing') return
  ledger.progress.pending = Math.max(0, ledger.progress.pending - 1)
  ledger.progress.processed = Math.min(ledger.progress.total, ledger.progress.processed + 1)
  if (succeeded) ledger.progress.completed++
  else ledger.progress.failed++
  if (ledger.progress.pending === 0) ledger.progress.status = 'done'
}

/** 队列当前积压数量（排队 + 运行） */
export function queueSize(): number {
  return scheduler.queuedCount()
}

/** 等待缩略图队列彻底空闲 */
export function waitForThumbnailIdle(): Promise<void> {
  return scheduler.onIdle()
}

/** 队列指标快照 */
export function getQueueMetrics(): ThumbnailQueueMetrics {
  return scheduler.metrics()
}

/** 当前后台并发上限（自适应后的实际值，供 /api/stats 展示） */
export function currentBackgroundConcurrency(): number {
  return scheduler.backgroundLimit
}

/** 记录一次因客户端断开被跳过的缩略图请求 */
export function registerThumbnailCancelled(): void {
  scheduler.registerCancelled()
}

/**
 * 取消当前（或指定）库尚未执行的缩略图任务并复位进度。
 *
 * 只作用于目标库：排到队时发现 `entry.cancelled` 直接空转退出（Promise 正常结束，
 * 不会让 /api/thumb 请求挂死）。删除库/关闭进程/测试清理时使用；切库不再调用它。
 */
export function clearThumbnailQueue(libraryId?: number | null): void {
  const target = libraryId === undefined ? currentLedgerKey() : libraryId
  for (const [key, entry] of queued) {
    if (entry.ledgerKey === target) {
      entry.cancelled = true
      queued.delete(key)
    }
  }
  for (const pending of pendingInteractive) {
    if (pending.ledgerKey === target) pending.cancelled = true
  }
  scheduler.resetCounters()
  const ledger = ledgerOf(target)
  ledger.batchId++
  ledger.progress = emptyProgress()
}

/** 删除库时释放该库账本 */
export function disposeThumbnailLedger(libraryId: number): void {
  ledgers.delete(libraryId)
}
