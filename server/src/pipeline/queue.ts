/**
 * 缩略图任务队列（数据库待办 + 内存调度投影，2026-12-25 解耦版）
 *
 * 职责边界（ADR-0014）：
 *   - `assets.thumb_status='pending'` 是唯一事实源（持久待办）；内存 `queued` 只是
 *     可重建的调度投影，进程重启不会丢任务；
 *   - 扫描/登记写入资产后调用 `wakeThumbnailQueue()` 唤醒本模块；队列按批从数据库
 *     懒加载 pending，维持一个较小的在内存排队水位，不再由扫描收尾一次性全量入队；
 *   - 进度直接按数据库 pending/done/error 统计，不再维护内存批次账本；
 *   - 交互缩略图（浏览请求）走高优先级车道；后台预热走共享池低优先级车道；
 *     两者复用 `resourceScheduler` 的统一计算预算（交互 > 扫描 > 后台缩略图）；
 *   - 同一库同一资产同档位只保留一份生成工作（排队去重 + ensureThumbnail 的
 *     in-flight 去重）；执行前校验库归属、资产行与文件签名，旧修订任务直接跳过；
 *   - 删除库/进程退出时 `clearThumbnailQueue` 取消尚未开始的任务并挂起懒加载。
 */
import { getDb } from '../db/index.js'
import { ensureThumbnail, isCacheUsable, thumbCachePath, assetRevision } from './thumbnails.js'
import { ThumbnailScheduler, type ThumbnailQueueMetrics } from './thumbnailScheduler.js'
import { createLogger } from '../core/logger.js'
import { inRequestScope, libraryPaths, runWithLibrary, type LibraryPaths } from '../core/libraryRuntime.js'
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

/** 当前库的缩略图进度快照（直接读数据库事实源，重启/切库不丢、不串） */
export function getThumbnailProgress(): ThumbnailProgress {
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
  const total = counts.total ?? 0
  const completed = counts.completed ?? 0
  const pending = counts.pending ?? 0
  const allFailed = counts.allFailed ?? 0
  const failed = counts.failed ?? 0
  // pending 还有未完成项 → preparing；否则只要库里有已处理项（成功或失败）就视为 done；
  // 空库/从未处理过 → idle（旧版由 beginThumbnailBatch 显式推进状态，现在由数据推导）
  const status: ThumbnailProgress['status'] =
    pending > 0 ? 'preparing' : total > 0 && completed + allFailed > 0 ? 'done' : 'idle'
  return {
    status,
    total,
    processed: completed + allFailed,
    completed,
    pending,
    failed,
  }
}

/** 队列去重键：库作用域 + 资产 id + 档位（库内 id 自增，不能跨库共用键） */
function stateKeyOf(lib: LibraryPaths): string {
  return lib.libraryId !== null ? `id:${lib.libraryId}` : `path:${lib.dbPath}`
}

function queuedKeyOf(stateKey: string, assetId: number, size: 'grid' | 'detail'): string {
  return `${stateKey}|${assetId}:${size}`
}

interface QueuedEntry {
  stateKey: string
  lib: LibraryPaths
  key: string
  priority: 'background' | 'user'
  /** 是否已经进入生成函数（尚未开始的排队任务可被交互请求提升；已开始的不可抢占） */
  started: boolean
  cancelled: boolean
}

/** 去重键（库标识 + 资产 id + 档位）→ 排队/执行中的调度投影 */
const queued = new Map<string, QueuedEntry>()

/** 交互请求（/api/thumb）排队记录：删库/关闭进程时需让它们尽快空转结束，避免悬挂或操作已删除的库 */
interface PendingInteractive {
  stateKey: string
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
const activeThumbCounts = new Map<string, number>()
const activeThumbWaiters = new Map<string, Array<() => void>>()

function stateKeyForClear(libraryId: number | null | undefined): string | null {
  if (libraryId === null || libraryId === undefined) {
    return inRequestScope() ? stateKeyOf(libraryPaths()) : null
  }
  return `id:${libraryId}`
}

function beginActiveThumb(stateKey: string): void {
  activeThumbCounts.set(stateKey, (activeThumbCounts.get(stateKey) ?? 0) + 1)
}

function endActiveThumb(stateKey: string): void {
  const next = Math.max(0, (activeThumbCounts.get(stateKey) ?? 1) - 1)
  if (next > 0) {
    activeThumbCounts.set(stateKey, next)
    return
  }
  activeThumbCounts.delete(stateKey)
  const waiters = activeThumbWaiters.get(stateKey)
  if (waiters) {
    activeThumbWaiters.delete(stateKey)
    for (const resolve of waiters) resolve()
  }
}

/** 等待指定库当前正在执行的缩略图任务全部结束（排队任务不阻塞；没有在途时立即完成） */
export function waitForLibraryThumbnailIdle(libraryId: number | null): Promise<void> {
  const stateKey = stateKeyForClear(libraryId)
  if (stateKey === null || (activeThumbCounts.get(stateKey) ?? 0) === 0) return Promise.resolve()
  return new Promise<void>((resolve) => {
    const list = activeThumbWaiters.get(stateKey) ?? []
    list.push(resolve)
    activeThumbWaiters.set(stateKey, list)
  })
}

export interface EnqueueItem {
  id: number
  type: 'photo' | 'video' | 'live'
}

/* ---------------- 数据库 pending 懒加载 ---------------- */

interface PendingThumbRow {
  id: number
  type: 'photo' | 'video' | 'live'
  file_size: number | null
  file_mtime: number | null
}

interface LibraryPumpState {
  key: string
  lib: LibraryPaths
  /** 上一批扫到的最后一个资产 id（避免每次都从全表待办开头重扫） */
  cursor: number
  timer: ReturnType<typeof setTimeout> | null
  suspended: boolean
  pumping: boolean
}

const pumpStates = new Map<string, LibraryPumpState>()

/** 每次从数据库读取的待办行数（只做索引范围扫描，不一次性把几万条塞进内存） */
const PUMP_BATCH_SIZE = 200
/** 内存中最多保留的待调度后台任务数下限（至少能填满共享池并留一点余量） */
const MIN_BACKGROUND_BUFFER = 8

function pumpHighWater(): number {
  return Math.max(MIN_BACKGROUND_BUFFER, resourceProfile.thumb.backgroundMax * 2)
}

function countScheduledForLibrary(stateKey: string): number {
  let n = 0
  for (const entry of queued.values()) {
    if (entry.stateKey === stateKey && !entry.cancelled) n++
  }
  return n
}

function schedulePump(state: LibraryPumpState, delay = 0): void {
  if (state.suspended || state.timer !== null) return
  state.timer = setTimeout(() => {
    state.timer = null
    runPump(state)
  }, delay)
  // 定时器只负责补队列，不应阻止 Node 进程自然退出（CLI/测试）
  state.timer.unref?.()
}

/**
 * 唤醒缩略图队列：扫描/登记写入资产后、启动恢复或失败项重试后调用。
 * 只登记「该库有待办」并安排一次懒加载，不在调用方同步批量入队。
 */
export function wakeThumbnailQueue(lib?: LibraryPaths): void {
  const snapshot: LibraryPaths = lib ? { ...lib } : { ...libraryPaths() }
  const key = stateKeyOf(snapshot)
  let state = pumpStates.get(key)
  if (!state) {
    state = { key, lib: snapshot, cursor: 0, timer: null, suspended: false, pumping: false }
    pumpStates.set(key, state)
  } else {
    state.lib = snapshot
    state.suspended = false
  }
  // 新登记/重试可能改变任意 id 的待办状态（例如覆盖旧资产），从头扫待办
  state.cursor = 0
  schedulePump(state, 0)
}

/** 同步跑一轮懒加载：从数据库按 id 顺序取 pending，补齐内存排队水位后立即返回 */
function runPump(state: LibraryPumpState): number {
  if (state.suspended || state.pumping) return 0
  state.pumping = true
  let scheduled = 0
  try {
    const highWater = pumpHighWater()
    while (!state.suspended && countScheduledForLibrary(state.key) < highWater) {
      let rows: PendingThumbRow[]
      try {
        rows = runWithLibrary(state.lib, () => {
          const db = getDb()
          return db
            .prepare(
              `SELECT id, type, file_size, file_mtime
               FROM assets
               WHERE thumb_status = 'pending' AND id > ?
               ORDER BY id
               LIMIT ?`,
            )
            .all(state.cursor, PUMP_BATCH_SIZE) as PendingThumbRow[]
        })
      } catch (err) {
        // 库已删除/连接已关闭：不再继续（删除流程会 dispose 本状态）
        if (!state.suspended) {
          log.warn(`[thumb] 读取缩略图待办失败（${state.key}）:`, (err as Error).message)
        }
        break
      }
      if (rows.length === 0) {
        state.cursor = 0
        break
      }

      let hitHighWater = false
      for (const row of rows) {
        if (state.suspended) break
        if (countScheduledForLibrary(state.key) >= highWater) {
          hitHighWater = true
          break
        }
        // 缓存对账：缓存文件已可用但 DB 仍 pending（例如上次写库前退出）→ 直接补记 done
        if (isCacheUsable(thumbCachePath('grid', row.id, state.lib.cacheDir))) {
          try {
            runWithLibrary(state.lib, () => {
              getDb()
                .prepare(
                  `UPDATE assets SET thumb_status='done', thumb_error=NULL
                   WHERE id=? AND thumb_status='pending'`,
                )
                .run(row.id)
            })
          } catch (err) {
            if (!state.suspended) {
              log.warn(`[thumb] 缓存对账写库失败 asset=${row.id}:`, (err as Error).message)
            }
          }
          state.cursor = row.id
          continue
        }
        const added = enqueueWithLib(
          state.lib,
          { id: row.id, type: row.type },
          'background',
          assetRevision(row.file_size, row.file_mtime),
        )
        if (added) scheduled++
        state.cursor = row.id
      }
      if (hitHighWater || state.suspended) break
      if (rows.length < PUMP_BATCH_SIZE) {
        state.cursor = 0
        break
      }
    }
  } finally {
    state.pumping = false
  }
  return scheduled
}

/* ---------------- 交互 / 后台任务提交 ---------------- */

/** 将浏览页面触发的交互任务放入共享队列，优先级高于后台 */
export function runInteractiveThumbnail<T>(task: () => Promise<T>): Promise<T | null> {
  // 在入队时捕获库作用域：任务真正执行时即使已切到别的库视图，也仍在原库上运行。
  // 切库不再作废任务；只有显式 clearThumbnailQueue(库)（删库/收尾）才让它空转返回 null，
  // 保证排队中的 HTTP 请求不会永久 pending。
  const lib: LibraryPaths = { ...libraryPaths() }
  const stateKey = stateKeyOf(lib)
  const pending: PendingInteractive = { stateKey, cancelled: false }
  pendingInteractive.add(pending)
  let result: T | null = null
  return scheduler
    .submit(async () => {
      if (pending.cancelled) return
      beginActiveThumb(stateKey)
      try {
        result = await runWithLibrary(lib, task)
      } finally {
        endActiveThumb(stateKey)
      }
    }, 'interactive')
    .then(() => (pending.cancelled ? null : result))
    .finally(() => pendingInteractive.delete(pending))
}

/**
 * 视口请求优先/提升已有后台任务（仅当它还在排队、尚未开始执行）：
 *  - 尚未开始：取消旧的后台排队项，由调用方立即提交交互任务（会排到交互车道前方）；
 *  - 已经开始：不抢占，交给 ensureThumbnail 的 in-flight 去重共享同一结果；
 *  - 没有排队项：返回 false。
 *
 * 被取消的旧调度队列项轮到时只会空转返回，不会重复生成。
 */
export function promoteQueuedThumbnail(assetId: number, size: 'grid' | 'detail' = 'grid'): boolean {
  if (size !== 'grid') return false
  const lib: LibraryPaths = { ...libraryPaths() }
  const stateKey = stateKeyOf(lib)
  const key = queuedKeyOf(stateKey, assetId, size)
  const entry = queued.get(key)
  if (!entry || entry.cancelled || entry.started || entry.priority !== 'background') return false
  entry.cancelled = true
  queued.delete(key)
  const state = pumpStates.get(stateKey)
  if (state) schedulePump(state, 0)
  return true
}

/** 取消某资产尚未开始的缩略图排队任务（删除资产/覆盖失效时调用；已开始的由修订校验兜底） */
export function cancelAssetThumbnailWork(assetId: number): void {
  const lib: LibraryPaths = { ...libraryPaths() }
  const stateKey = stateKeyOf(lib)
  const key = queuedKeyOf(stateKey, assetId, 'grid')
  const entry = queued.get(key)
  if (!entry) return
  entry.cancelled = true
  queued.delete(key)
}

function enqueueWithLib(
  lib: LibraryPaths,
  item: EnqueueItem,
  priority: 'background' | 'user',
  expectedRev?: string,
): boolean {
  const stateKey = stateKeyOf(lib)
  const key = queuedKeyOf(stateKey, item.id, 'grid')
  const existing = queued.get(key)
  if (existing && !existing.cancelled) {
    // 已有后台任务尚未开始 → 交互/手动重试可「提升」为高优先级；其他情况保持一份工作
    if (priority === 'user' && existing.priority === 'background' && !existing.started) {
      existing.cancelled = true
      queued.delete(key)
    } else {
      return false
    }
  }

  const entry: QueuedEntry = {
    stateKey,
    lib,
    key,
    priority,
    started: false,
    cancelled: false,
  }
  queued.set(key, entry)

  const job = async () => {
    // 关键：排队期间被 clearThumbnailQueue/cancelAssetThumbnailWork 取消的条目不能再进入 ensureThumbnail。
    if (entry.cancelled) return
    entry.started = true
    beginActiveThumb(stateKey)
    try {
      await runWithLibrary(lib, () =>
        ensureThumbnail(
          item.id,
          'grid',
          priority === 'background' ? 'background' : 'interactive',
          expectedRev,
        ),
      )
    } catch (error: unknown) {
      if (!entry.cancelled) {
        log.error(`[thumb] 生成失败 asset=${item.id} size=grid:`, error)
      }
    } finally {
      endActiveThumb(stateKey)
      if (queued.get(key) === entry) queued.delete(key)
      // 释放一个排队位置后继续从数据库补下一个待办（如果此前已唤醒且未挂起）
      const state = pumpStates.get(stateKey)
      if (state) schedulePump(state, 0)
    }
  }

  void scheduler.submit(job, priority === 'user' ? 'interactive' : 'background').catch((error: unknown) => {
    log.error(`[thumb] 队列任务异常 asset=${item.id} size=grid:`, error)
  })
  return true
}

/**
 * 提交一个资产的网格缩略图任务（同一库同一资产自动去重）。
 * 正常预热由 `wakeThumbnailQueue()` 从数据库懒加载；本入口保留给显式重试/测试。
 */
export function enqueueAsset(
  item: EnqueueItem,
  priority: 'background' | 'user' = 'background',
  expectedRev?: string,
): void {
  const lib: LibraryPaths = { ...libraryPaths() }
  enqueueWithLib(lib, item, priority, expectedRev)
}

/** 队列当前积压数量（排队 + 运行） */
export function queueSize(): number {
  return scheduler.queuedCount()
}

/**
 * 等待缩略图队列彻底空闲。
 * 已唤醒的库会持续从数据库补下一批 pending，所以这里循环「补队列 → 等调度器清空」，
 * 直到所有未挂起库都没有可加载的待办（CLI 预热/测试收尾用）。
 */
export async function waitForThumbnailIdle(): Promise<void> {
  for (;;) {
    let scheduledNow = 0
    for (const state of pumpStates.values()) {
      if (state.suspended || state.pumping) continue
      if (state.timer !== null) {
        clearTimeout(state.timer)
        state.timer = null
      }
      scheduledNow += runPump(state)
    }
    if (scheduler.queuedCount() > 0) {
      await scheduler.onIdle()
      continue
    }
    if (scheduledNow > 0) continue
    break
  }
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
 * 取消当前（或指定）库尚未执行的缩略图任务并复位该库的懒加载状态。
 *
 * 只作用于目标库：排到队时发现 `entry.cancelled` 直接空转退出（Promise 正常结束，
 * 不会让 /api/thumb 请求挂死）。删除库/关闭进程/测试清理时使用；切库不再调用它。
 * 调用后该库的懒加载处于挂起状态，直到下一次 wakeThumbnailQueue()（例如重新登记/重启）。
 */
export function clearThumbnailQueue(libraryId?: number | null): void {
  const targetKey = stateKeyForClear(libraryId)
  const match = (key: string): boolean => targetKey === null || key === targetKey
  for (const [key, entry] of queued) {
    if (match(entry.stateKey)) {
      entry.cancelled = true
      queued.delete(key)
    }
  }
  for (const pending of pendingInteractive) {
    if (match(pending.stateKey)) pending.cancelled = true
  }
  scheduler.resetCounters()

  const states = targetKey === null ? [...pumpStates.values()] : [pumpStates.get(targetKey)].filter(Boolean)
  for (const state of states) {
    if (!state) continue
    state.suspended = true
    state.cursor = 0
    if (state.timer !== null) {
      clearTimeout(state.timer)
      state.timer = null
    }
  }
}

/** 删除库时释放该库的懒加载状态（调用前应已 clearThumbnailQueue 并等待在途归零） */
export function disposeThumbnailLedger(libraryId: number): void {
  const key = `id:${libraryId}`
  const state = pumpStates.get(key)
  if (state?.timer != null) clearTimeout(state.timer)
  pumpStates.delete(key)
  activeThumbWaiters.delete(key)
  activeThumbCounts.delete(key)
}
