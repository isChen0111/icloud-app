/**
 * 统一弹性计算调度器（2026-12-21）
 *
 * 把原来彼此独立的「缩略图槽位」和「扫描槽位」合并成一份计算预算：
 *   - 交互缩略图（interactive）：最高优先级，受总预算约束；默认不固定保留额度；
 *   - 扫描（scan）与后台缩略图预热（thumbnail-background）：共用动态共享池；
 *   - 兼容未来升级：构造参数 interactiveReserved 可固定留出一部分总预算只给交互，
 *     此时后台最多只能用 sharedCapacity = totalCapacity - interactiveReserved。
 *     当前资源画像默认 interactiveReserved=0（交互靠优先级插队，后台可用满总预算），
 *     该能力保留给以后按交互活跃度做动态保留或多用户公平调度；
 *   - 总运行数永不超过 totalCapacity；后台运行数（扫描 + 后台缩略图）永不超过
 *     当前 sharedCapacity。
 *
 * 调度语义：
 *   - 交互队列 > 扫描队列 > 后台缩略图队列（同级 FIFO）；
 *   - 非抢占：已在运行的任务不会被强行中断；高优任务通过「下一个空位优先派发」获得资源；
 *   - work-conserving：默认无固定交互保留时，后台可把总预算用满；有扫描等待时停止派发新的
 *     后台缩略图，等待中的扫描优先拿下一个空位；
 *   - setSharedCapacity 只影响之后派发的新任务，不抢占运行中的任务；运行中数量高于新上限时
 *     先自然消化，直到回落到上限以下才继续派发后台任务。
 *
 * 说明：槽位/许可是应用层的逻辑预算，不是 CPU 核心或线程本身；最终吞吐由 sharp/ffmpeg
 * 线程数与真实硬件决定，因此资源画像会结合基准测试给出总预算。
 *
 * 异步上下文（2026-12-26 修复）：`submit()` 时用 `AsyncLocalStorage.snapshot()` 捕获调用方的
 * 异步上下文，任务真正被派发时在快照里执行。这样即使任务在队列里等了一会儿、由别的任务
 * 结束后的 `dispatch()` 叫号，也仍然带着提交时的照片库作用域（不会丢失，也不会串到别的库）。
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { resourceProfile } from './resources.js'

export type WorkClass = 'interactive' | 'scan' | 'thumbnail-background'

export interface ResourceSchedulerOptions {
  /** 总计算预算（交互 + 扫描 + 后台缩略图同时运行的任务总数上限） */
  totalCapacity: number
  /** 固定留给交互任务的额度（默认 0 = 不固定保留；预留给未来动态保留升级） */
  interactiveReserved?: number
  /** 共享弹性池初始 / 下限 / 上限 */
  sharedInitial?: number
  sharedMin?: number
  sharedMax?: number
  /** 全局同时运行的扫描上限（默认 0 = 不接纳扫描任务） */
  scanMaxConcurrent?: number
  /** 后台缩略图单独的并发上限（默认 = 共享池上限） */
  thumbnailBackgroundMax?: number
}

export interface SchedulerCounts {
  total: number
  interactive: number
  scan: number
  thumbnailBackground: number
}

/** 某类任务的排队等待统计（累计自进程启动；用于判断是否需要动态交互保留） */
export interface ClassWaitStats {
  count: number
  totalMs: number
  maxMs: number
  lastMs: number
}

export interface ResourceSchedulerSnapshot {
  totalCapacity: number
  interactiveReserved: number
  sharedCapacity: number
  sharedMin: number
  sharedMax: number
  scanMaxConcurrent: number
  thumbnailBackgroundMax: number
  running: SchedulerCounts
  waiting: SchedulerCounts
  waitMs: {
    interactive: ClassWaitStats
    scan: ClassWaitStats
    thumbnailBackground: ClassWaitStats
  }
}

interface QueueItem {
  job: () => Promise<unknown> | unknown
  /** 提交时捕获的异步上下文快照（见 submit 说明） */
  runInContext: <T>(fn: () => T) => T
  resolve: (value: unknown) => void
  reject: (reason: unknown) => void
  cls: WorkClass
  enqueuedAt: number
}

type QueueBuckets = Record<WorkClass, QueueItem[]>
type RunningCounts = Record<WorkClass, number>

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n))
}

function normalizeInt(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback
  return Math.floor(value)
}

export class ResourceScheduler {
  totalCapacity: number
  interactiveReserved: number
  sharedMin: number
  sharedMax: number
  scanMaxConcurrent: number
  thumbnailBackgroundMax: number

  private sharedCapacity: number
  private readonly queues: QueueBuckets = {
    interactive: [],
    scan: [],
    'thumbnail-background': [],
  }
  private readonly running: RunningCounts = {
    interactive: 0,
    scan: 0,
    'thumbnail-background': 0,
  }
  private readonly waitStats: Record<WorkClass, ClassWaitStats> = {
    interactive: { count: 0, totalMs: 0, maxMs: 0, lastMs: 0 },
    scan: { count: 0, totalMs: 0, maxMs: 0, lastMs: 0 },
    'thumbnail-background': { count: 0, totalMs: 0, maxMs: 0, lastMs: 0 },
  }
  private dispatching = false
  private readonly thumbIdleWaiters: Array<() => void> = []
  private readonly allIdleWaiters: Array<() => void> = []

  constructor(options: ResourceSchedulerOptions) {
    this.totalCapacity = Math.max(1, normalizeInt(options.totalCapacity, 1))
    // 单额度时无法既保留交互又让后台运行：与旧语义一致，total=1 时保留数钳制为 0
    this.interactiveReserved = clamp(
      normalizeInt(options.interactiveReserved, 0),
      0,
      Math.max(0, this.totalCapacity - 1),
    )
    const maxPossibleShared = this.totalCapacity - this.interactiveReserved
    this.sharedMax = clamp(normalizeInt(options.sharedMax, maxPossibleShared), 0, maxPossibleShared)
    const defaultMin = Math.min(1, this.sharedMax)
    this.sharedMin = clamp(normalizeInt(options.sharedMin, defaultMin), 0, this.sharedMax)
    this.sharedCapacity = clamp(
      normalizeInt(options.sharedInitial, this.sharedMax),
      this.sharedMin,
      this.sharedMax,
    )
    this.scanMaxConcurrent = Math.max(0, normalizeInt(options.scanMaxConcurrent, 0))
    const defaultThumbMax = Math.max(0, this.sharedMax)
    this.thumbnailBackgroundMax = clamp(
      normalizeInt(options.thumbnailBackgroundMax, defaultThumbMax),
      defaultThumbMax > 0 ? 1 : 0,
      defaultThumbMax,
    )
  }

  /** 当前共享池额度（扫描 + 后台缩略图） */
  get currentSharedCapacity(): number {
    return this.sharedCapacity
  }

  /** 当前运行中的任务总数 */
  get runningTotal(): number {
    return this.running.interactive + this.running.scan + this.running['thumbnail-background']
  }

  /** 当前后台运行数（扫描 + 后台缩略图） */
  get runningBackground(): number {
    return this.running.scan + this.running['thumbnail-background']
  }

  /** 提交一个任务进入对应类别队列；返回其完成结果的 Promise */
  submit<T>(job: () => Promise<T> | T, cls: WorkClass): Promise<T> {
    // 在提交点捕获当前异步上下文（如 runWithLibrary 绑定的照片库作用域），
    // 而不是等 dispatch 时再取：派发可能由别的任务结束后触发，那时的上下文不属于本任务。
    const runInContext = AsyncLocalStorage.snapshot()
    return new Promise<T>((resolve, reject) => {
      const item: QueueItem = {
        job,
        runInContext,
        resolve: resolve as (value: unknown) => void,
        reject,
        cls,
        enqueuedAt: Date.now(),
      }
      this.queues[cls].push(item)
      this.dispatch()
    })
  }

  /** 动态调整共享弹性池额度（只影响之后派发，不抢占运行中任务） */
  setSharedCapacity(next: number): void {
    const value = clamp(normalizeInt(next, this.sharedCapacity), this.sharedMin, this.sharedMax)
    if (value === this.sharedCapacity) return
    this.sharedCapacity = value
    this.dispatch()
  }

  /**
   * 运行中切换性能预设：重新设定总预算、共享池上下限/当前额度、扫描与后台缩略图上限。
   * 只影响之后派发，**不抢占运行中的任务**：调低后运行中数量高于新上限时先自然消化，
   * 掉到上限以下才继续派发；调用 `dispatch()` 让空出的额度立刻服务已排队任务。
   */
  reconfigure(options: {
    totalCapacity?: number
    interactiveReserved?: number
    sharedInitial?: number
    sharedMin?: number
    sharedMax?: number
    scanMaxConcurrent?: number
    thumbnailBackgroundMax?: number
  }): void {
    const total = Math.max(1, normalizeInt(options.totalCapacity ?? this.totalCapacity, this.totalCapacity))
    const reserved = clamp(
      normalizeInt(options.interactiveReserved ?? this.interactiveReserved, this.interactiveReserved),
      0,
      Math.max(0, total - 1),
    )
    const maxPossibleShared = total - reserved
    const sharedMax = clamp(
      normalizeInt(options.sharedMax ?? this.sharedMax, this.sharedMax),
      0,
      maxPossibleShared,
    )
    const sharedMin = clamp(normalizeInt(options.sharedMin ?? this.sharedMin, this.sharedMin), 0, sharedMax)

    this.totalCapacity = total
    this.interactiveReserved = reserved
    this.sharedMax = sharedMax
    this.sharedMin = sharedMin
    this.sharedCapacity = clamp(
      normalizeInt(options.sharedInitial ?? this.sharedCapacity, this.sharedCapacity),
      sharedMin,
      sharedMax,
    )
    this.scanMaxConcurrent = Math.max(
      0,
      normalizeInt(options.scanMaxConcurrent ?? this.scanMaxConcurrent, this.scanMaxConcurrent),
    )
    const defaultThumbMax = Math.max(0, sharedMax)
    this.thumbnailBackgroundMax = clamp(
      normalizeInt(
        options.thumbnailBackgroundMax ?? this.thumbnailBackgroundMax,
        this.thumbnailBackgroundMax,
      ),
      defaultThumbMax > 0 ? 1 : 0,
      defaultThumbMax,
    )
    this.dispatch()
  }

  /** 等待所有缩略图任务（交互 + 后台）空闲；不等待扫描任务 */
  waitForThumbnailsIdle(): Promise<void> {
    if (this.isThumbnailsIdle()) return Promise.resolve()
    return new Promise<void>((resolve) => {
      this.thumbIdleWaiters.push(resolve)
    })
  }

  /** 等待所有类别任务空闲（诊断/测试用） */
  waitForAllIdle(): Promise<void> {
    if (this.isAllIdle()) return Promise.resolve()
    return new Promise<void>((resolve) => {
      this.allIdleWaiters.push(resolve)
    })
  }

  /** 缩略图积压数（运行 + 排队） */
  queuedThumbnailCount(): number {
    return (
      this.running.interactive +
      this.running['thumbnail-background'] +
      this.queues.interactive.length +
      this.queues['thumbnail-background'].length
    )
  }

  snapshot(): ResourceSchedulerSnapshot {
    const queuedInteractive = this.queues.interactive.length
    const queuedScan = this.queues.scan.length
    const queuedThumb = this.queues['thumbnail-background'].length
    return {
      totalCapacity: this.totalCapacity,
      interactiveReserved: this.interactiveReserved,
      sharedCapacity: this.sharedCapacity,
      sharedMin: this.sharedMin,
      sharedMax: this.sharedMax,
      scanMaxConcurrent: this.scanMaxConcurrent,
      thumbnailBackgroundMax: this.thumbnailBackgroundMax,
      running: {
        total: this.runningTotal,
        interactive: this.running.interactive,
        scan: this.running.scan,
        thumbnailBackground: this.running['thumbnail-background'],
      },
      waiting: {
        total: queuedInteractive + queuedScan + queuedThumb,
        interactive: queuedInteractive,
        scan: queuedScan,
        thumbnailBackground: queuedThumb,
      },
      waitMs: {
        interactive: { ...this.waitStats.interactive },
        scan: { ...this.waitStats.scan },
        thumbnailBackground: { ...this.waitStats['thumbnail-background'] },
      },
    }
  }

  private pickNextClass(): WorkClass | null {
    if (this.runningTotal >= this.totalCapacity) return null

    // 1. 交互任务最高优先级：只受总预算约束，不占后台共享池
    if (this.queues.interactive.length > 0) return 'interactive'

    // 2. 后台任务受共享池约束；扫描优先于后台缩略图
    if (this.runningBackground >= this.sharedCapacity) return null
    if (this.queues.scan.length > 0 && this.running.scan < this.scanMaxConcurrent) return 'scan'
    if (
      this.queues['thumbnail-background'].length > 0 &&
      this.running['thumbnail-background'] < this.thumbnailBackgroundMax
    ) {
      return 'thumbnail-background'
    }
    return null
  }

  private dispatch(): void {
    if (this.dispatching) return
    this.dispatching = true
    try {
      while (true) {
        const cls = this.pickNextClass()
        if (!cls) break
        const item = this.queues[cls].shift()
        if (!item) break
        this.recordWait(cls, Math.max(0, Date.now() - item.enqueuedAt))
        this.running[cls]++
        this.start(item)
      }
    } finally {
      this.dispatching = false
    }
    this.notifyIdle()
  }

  private recordWait(cls: WorkClass, waitMs: number): void {
    const stat = this.waitStats[cls]
    stat.count++
    stat.totalMs += waitMs
    stat.lastMs = waitMs
    if (waitMs > stat.maxMs) stat.maxMs = waitMs
  }

  private start(item: QueueItem): void {
    void (async () => {
      try {
        // 推迟到微任务执行任务体：保持与队列语义一致，避免 submit 内同步执行长任务。
        // 任务体必须在提交时的上下文快照里运行，防止排队后拿到派发者的库作用域。
        const value = await Promise.resolve().then(() => item.runInContext(() => item.job()))
        this.finish(item.cls)
        item.resolve(value)
      } catch (err) {
        this.finish(item.cls)
        item.reject(err)
      }
    })()
  }

  private finish(cls: WorkClass): void {
    this.running[cls] = Math.max(0, this.running[cls] - 1)
    this.dispatch()
  }

  private isThumbnailsIdle(): boolean {
    return (
      this.running.interactive === 0 &&
      this.running['thumbnail-background'] === 0 &&
      this.queues.interactive.length === 0 &&
      this.queues['thumbnail-background'].length === 0
    )
  }

  private isAllIdle(): boolean {
    return (
      this.runningTotal === 0 &&
      this.queues.interactive.length === 0 &&
      this.queues.scan.length === 0 &&
      this.queues['thumbnail-background'].length === 0
    )
  }

  private notifyIdle(): void {
    if (this.isThumbnailsIdle() && this.thumbIdleWaiters.length > 0) {
      const waiters = this.thumbIdleWaiters.splice(0)
      for (const resolve of waiters) resolve()
    }
    if (this.isAllIdle() && this.allIdleWaiters.length > 0) {
      const waiters = this.allIdleWaiters.splice(0)
      for (const resolve of waiters) resolve()
    }
  }
}

/**
 * 进程级共享调度器：缩略图与扫描都从这里申请并发额度。
 * 采用单例是为了让「缩略图后台预热」与「扫描」真正共享同一份计算预算；
 * 单测可自行 new ResourceScheduler 构造独立实例，不依赖此单例。
 */
export const resourceScheduler = new ResourceScheduler({
  totalCapacity: resourceProfile.thumb.total,
  interactiveReserved: resourceProfile.thumb.interactive,
  sharedInitial: resourceProfile.thumb.backgroundInitial,
  sharedMin: resourceProfile.thumb.backgroundMin,
  sharedMax: resourceProfile.thumb.backgroundMax,
  scanMaxConcurrent: resourceProfile.scan.maxConcurrent,
  thumbnailBackgroundMax: resourceProfile.thumb.backgroundMax,
})
