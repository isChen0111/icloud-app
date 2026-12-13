/**
 * 任务队列（单一调度器，F-01 修复 2026-10-06；事件让位改造 2026-10-07）
 *
 * 后台和交互任务共享一个总并发预算：
 * - 单一 PQueue 的 concurrency 固定 = thumbConcurrency，总运行数严格 ≤ 预算
 *   （旧实现用双队列互推并发值，8 后台运行中 + 1 交互会产生 9 个并发，见审查报告 F-01）。
 * - 交互优先由调度器 priority 表达（交互 10 / 后台 0，排队时插队）；后台任务始终入队，
 *   交互任务不足时用后台填满剩余槽位（事件让位：零时间参数、零槽位浪费，见 thumbnailScheduler）。
 * - 同一资产重复入队：用 Set 去重（懒生成 + 滚动浏览时同一张图可能被反复请求）。
 *
 * 对外接口（enqueueAsset / runInteractiveThumbnail / beginThumbnailBatch /
 * resetThumbnailProgress / getThumbnailProgress / queueSize）保持不变，
 * 调用方（thumb.ts / scanner / stats.ts / thumbnail-errors.ts）无需改动。
 * 调度核心见 thumbnailScheduler.ts（纯逻辑、可单测）。
 */
import { config } from '../config.js'
import { getDb } from '../db/index.js'
import { ensureThumbnail } from './thumbnails.js'
import { ThumbnailScheduler, type ThumbnailQueueMetrics } from './thumbnailScheduler.js'
import { createLogger } from '../core/logger.js'
import { libraryPaths } from '../core/libraryRuntime.js'

const log = createLogger('queue')

/** 交互与后台共享的调度器：总并发 = config.thumbConcurrency */
const scheduler = new ThumbnailScheduler({
  concurrency: config.thumbConcurrency,
})

/** 一条排队记录：属于哪个库的账本 + 要回填进度的批次号集合 */
interface QueuedEntry {
  ledger: LibraryLedger
  batches: Set<number>
}

/** 去重键（带库标识，见下方 enqueueAsset）→ 排队记录 */
const queued = new Map<string, QueuedEntry>()

/**
 * 队列世代（R-06 修复，2026-10-28）。
 *
 * 切库时不再清空 p-queue 的排队任务（`clear()` 会丢弃任务并让它们的 Promise 永不 settle，
 * 表现为 /api/thumb 请求挂死、占满浏览器同域连接）。改为把世代 +1：
 * 旧任务仍留在队列里，但轮到执行时发现世代不符就直接返回，Promise 正常结束。
 * 代价是这些任务会「空转」一遍，单个只花几微秒。
 */
let queueGeneration = 0

export interface ThumbnailProgress {
  status: 'idle' | 'preparing' | 'done'
  total: number
  processed: number
  completed: number
  pending: number
  failed: number
}

/**
 * 缩略图账本（阶段 3-6：按库分片）
 *
 * 改造前 progress 与 batchId 是模块级单例：切库后新库接着用旧库的数字，
 * 表现为「照片墙已经全出图了，进度条还停在 62%」，或者反过来「新库刚进就显示 99%」。
 * 预算（并发数）仍然全局 —— 那属于这台电脑，不属于某个库；分片的只是**计数**。
 *
 * 分片之后切回去还能看到那个库原来的进度；`beginThumbnailBatch()` 会按该库的 DB 重算，
 * 所以即便账本里没有记录（首次进入该库），也不会显示错数字。
 */
interface LibraryLedger {
  batchId: number
  progress: ThumbnailProgress
}

function emptyProgress(): ThumbnailProgress {
  return { status: 'idle', total: 0, processed: 0, completed: 0, pending: 0, failed: 0 }
}

/** libraryId → 账本；`null` 键代表「无激活库」 */
const ledgers = new Map<number | null, LibraryLedger>()

/** 当前激活库的账本键（切库即换键，各库互不影响） */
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

/** 入队参数 */
export interface EnqueueItem {
  id: number
  type: 'photo' | 'video' | 'live'
}

/** 从持久化资产状态初始化累计进度；重启服务不会丢失已生成数量。 */
export function beginThumbnailBatch(): void {
  const ledger = currentLedger()
  ledger.batchId++
  // 关键（2026-10-07 体检修复）：把当前在途任务「过继」到新批次。
  // 任务入队时关联的是当时的批次号，重建账本后它们手里还是旧号，完成时
  // recordThumbnailResult 对不上新 batchId 会被整批丢弃 → 新批次 pending
  // 永不减少、进度条卡死（卡死数 = 重建账本时的在途任务数，不会自愈）。
  // 场景：后台任务在跑时用户对失败项点「忽略/重试」（本函数被调用）。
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

/** 新一轮扫描开始时隐藏上一轮的任务进度，直到本轮待处理总量确定。 */
export function resetThumbnailProgress(): void {
  const ledger = currentLedger()
  ledger.batchId++
  ledger.progress = emptyProgress()
}

/** 当前库的进度快照（切库后自然会读到另一个库的账本） */
export function getThumbnailProgress(): ThumbnailProgress {
  return { ...currentLedger().progress }
}

/** 将直接由浏览页面触发的任务放入共享队列，并优先于剩余后台任务执行。 */
export function runInteractiveThumbnail<T>(task: () => Promise<T>): Promise<T | null> {
  const gen = queueGeneration
  let result: T | null = null
  return scheduler
    .submit(async () => {
      // R-06：切库换代后，旧库排队中的交互任务直接空转（不再拿旧 id 去查新库），
      // Promise 正常 resolve 成 null，请求不会挂死。调用方（thumb.ts）已按 falsy 处理。
      if (gen !== queueGeneration) return
      result = await task()
    }, 'interactive')
    .then(() => result)
}

/**
 * 提交一个资产的网格缩略图任务。
 * 调用方可并发触发多次，内部自动去重（同一 key 只入队一次）。
 */
export function enqueueAsset(item: EnqueueItem, priority: 'background' | 'user' = 'background'): void {
  const size = 'grid'
  // 去重键带库标识：资产 id 是每库自增的，lib1 的 42 与 lib6 的 42 是两张照片。
  // 改造前只用 `42:grid` 做键，切库后新库那条会被旧库在途任务「顶掉」而不生成。
  const ledger = currentLedger()
  const key = `${currentLedgerKey() ?? 'none'}|${item.id}:${size}`
  const batchId = ledger.batchId
  const existing = queued.get(key)
  if (existing) {
    if (ledger.progress.status === 'preparing') existing.batches.add(batchId)
    return
  }
  const batches = new Set<number>()
  if (ledger.progress.status === 'preparing') batches.add(batchId)
  queued.set(key, { ledger, batches })

  const gen = queueGeneration
  const job = () => {
    // R-06：切库换代后，旧库的排队任务不再真正生成（否则会用旧 id 去新库里找图）
    if (gen !== queueGeneration) return Promise.resolve()
    return ensureThumbnail(item.id, size, priority === 'background' ? 'background' : 'interactive')
      .then((result) => {
        for (const id of batches) recordThumbnailResult(ledger, id, result !== null)
      })
      .catch((error: unknown) => {
        // R-05 修复（2026-10-28）：这里不再 `throw`。
        // 结果已经记录，再抛出去只会变成「无人处理的 Promise 拒绝」——
        // Node 15+ 默认把 unhandledRejection 当作未捕获异常直接终止进程，
        // 即一张缩略图生成失败就足以让整个后端退出。错误就此打住，只写日志。
        for (const id of batches) recordThumbnailResult(ledger, id, false)
        log.error(`[thumb] 生成失败 asset=${item.id} size=${size}:`, error)
      })
      .finally(() => queued.delete(key))
  }
  // 不 await：任务完成通过 batch 记录/缓存就绪反馈，调用方不需要本任务的 Promise。
  // 末尾的 catch 是双保险：即使 job 内部还有未预料到的抛出，也不会升级成 unhandledRejection。
  void scheduler
    .submit(job, priority === 'user' ? 'interactive' : 'background')
    .catch((error: unknown) => {
      log.error(`[thumb] 队列任务异常 asset=${item.id} size=${size}:`, error)
    })
}

function recordThumbnailResult(ledger: LibraryLedger, batchId: number, succeeded: boolean): void {
  // 账本可能是「切库前那一本」：任务完成时已经到了另一个库，就按它自己那本记
  if (batchId !== ledger.batchId || ledger.progress.status !== 'preparing') return
  // P2-3：账本边界保护。重试失败项（error→pending 重新统计）与在途任务过继
  // 等边界下，pending 计数可能短暂与在途任务数不对齐，clamp 保证 pending 不为负、
  // processed 不超 total（前端百分比不会 >100%、进度条不会卡在 preparing）。
  ledger.progress.pending = Math.max(0, ledger.progress.pending - 1)
  ledger.progress.processed = Math.min(ledger.progress.total, ledger.progress.processed + 1)
  if (succeeded) ledger.progress.completed++
  else ledger.progress.failed++
  if (ledger.progress.pending === 0) ledger.progress.status = 'done'
}

/** 队列当前积压数量（供 /api/stats 展示）：排队 + 运行 + 浏览挂起 */
export function queueSize(): number {
  return scheduler.queuedCount()
}

/**
 * 等待缩略图队列彻底空闲（R-20）。
 * 命令行扫描跑完若直接 process.exit，正在写的任务会被切断；
 * cli-scan 在退出前 await 本函数（--no-thumbs 时不入队，也就无需等待）。
 */
export function waitForThumbnailIdle(): Promise<void> {
  return scheduler.onIdle()
}

/** 队列指标快照（运行中 / 交互运行中 / 交互等待 / 已跳过），供 /api/stats 展示 */
export function getQueueMetrics(): ThumbnailQueueMetrics {
  return scheduler.metrics()
}

/** F-02 轻量版：记录一次因客户端断开被跳过（未开始生成）的缩略图请求 */
export function registerThumbnailCancelled(): void {
  scheduler.registerCancelled()
}

/**
 * 切库时作废旧库的缩略图任务（R-06 修复，2026-10-28）：
 * 世代 +1 → 排队中的旧库任务轮到执行时直接空转退出，Promise 正常 settle（不再悬挂）；
 * 正在运行的旧库任务继续跑完，但它在写库前会校验库归属（thumbnails.ts 的 ownerDbPath，
 * 审查 C-02），切库后整段放弃、一条 UPDATE 都不执行 —— 不会写到新库的同 id 行。
 * 进度账本只复位**当前（即将离开的）库**那一本：账本已按库分片，
 * 清掉别人的进度既没道理，也会让切回去时数字凭空消失。
 */
export function clearThumbnailQueue(): void {
  queueGeneration++
  queued.clear()
  scheduler.resetCounters()
  resetThumbnailProgress()
}
