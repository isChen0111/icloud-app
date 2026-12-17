/**
 * 缩略图任务调度器（多库硬件自适应版，2026-12-17 重构）
 *
 * 两条硬约束：
 *   1. **总运行数永不超过总槽位**（`concurrency`）——单一的「执行队列」centralQueue 负责，
 *      交互与后台任务最终都在这里按总并发执行，结构上不可能超限；
 *   2. **交互保留槽位不被后台占用**——后台任务先经过 backgroundGate（独立并发闸门），
 *      其上限初始为 `total - interactiveReserved`，运行中可按事件循环/内存反馈动态调低
 *      或恢复。交互任务不经 backgroundGate，直接进 centralQueue 且 priority 更高，因此
 *      即使后台很多、机器吃紧，也始终有空槽位供用户正在看的缩略图立即执行。
 *
 * 保留旧版「交互优先插队 + 后台填满可用槽位」语义：当没有交互任务时，后台可以填满
 * 留给它的全部后台槽位（低配机器留 1 个给交互，高配机器总槽位更大）；后台槽位上限
 * 动态调整不会拒绝任务，只是让后台排队慢一点。
 */
import PQueue from 'p-queue'

export interface ThumbnailSchedulerOptions {
  /** 总并发预算（后台 + 交互同时运行的任务总数上限） */
  concurrency: number
  /** 固定留给交互任务的槽位数（默认 0 = 兼容旧语义，后台可占满全部槽位） */
  interactiveReserved?: number
  /** 后台槽位初始值（默认 = concurrency - interactiveReserved） */
  backgroundConcurrency?: number
}

export interface ThumbnailQueueMetrics {
  /** 当前正在运行的任务总数（后台 + 交互） */
  running: number
  /** 正在运行的交互任务数（浏览中照片的生成请求） */
  interactiveRunning: number
  /** 排队等待的交互任务数 */
  interactiveWaiting: number
  /** 因客户端断开被跳过的请求累计数 */
  cancelled: number
  /** 后台槽位当前上限（自适应调整时变化） */
  backgroundLimit: number
  /** 当前后台运行数（估算：总运行 - 交互运行） */
  backgroundRunning: number
}

/** 任务优先级：交互 = 急诊（插队），后台 = 普通门诊（排队） */
const PRIORITY = {
  interactive: 10,
  background: 0,
} as const

export class ThumbnailScheduler {
  /** 执行队列：所有任务真正在这里运行，总并发永不超限 */
  private readonly centralQueue: PQueue
  /** 后台闸门：限制后台任务可占用的最大槽位（交互保留槽位不被后台吃掉） */
  private readonly backgroundGate: PQueue
  private readonly totalConcurrency: number
  private readonly interactiveReserved: number

  private interactiveRunningCount = 0
  private interactiveWaitingCount = 0
  private cancelledCount = 0

  constructor(options: ThumbnailSchedulerOptions) {
    this.totalConcurrency = Math.max(1, Math.floor(options.concurrency))
    // 保留槽位最多只能占总槽位的「除一个后台槽位以外的部分」：若 total=1 且传 reserved=1，
    // 后台可占用的上限会被 Math.max(1, total-reserved) 抬成 1，后台就会占满唯一槽位，
    // 交互保留形同虚设。这里把预留数钳制到 total-1（total=1 时即不预留），与资源画像口径一致。
    this.interactiveReserved = Math.max(
      0,
      Math.min(
        Math.max(0, this.totalConcurrency - 1),
        Math.floor(options.interactiveReserved ?? 0),
      ),
    )
    this.centralQueue = new PQueue({ concurrency: this.totalConcurrency })
    const maxBackground = Math.max(1, this.totalConcurrency - this.interactiveReserved)
    const initialBackground = Math.max(
      1,
      Math.min(maxBackground, Math.floor(options.backgroundConcurrency ?? maxBackground)),
    )
    this.backgroundGate = new PQueue({ concurrency: initialBackground })
  }

  /**
   * 提交一个任务。
   * - interactive：直接进执行队列，priority 10 先于后台出队；
   * - background：先过后台闸门，再进执行队列 priority 0；交互不足时填满后台可用槽位。
   */
  submit(job: () => Promise<unknown>, priority: 'interactive' | 'background'): Promise<unknown> {
    const isInteractive = priority === 'interactive'
    if (isInteractive) this.interactiveWaitingCount++

    const wrapped = async (): Promise<unknown> => {
      if (isInteractive) {
        this.interactiveWaitingCount--
        this.interactiveRunningCount++
      }
      try {
        return await job()
      } finally {
        if (isInteractive) this.interactiveRunningCount--
      }
    }

    if (isInteractive) {
      return this.centralQueue.add(wrapped, { priority: PRIORITY.interactive })
    }
    // 后台：先占据一个后台槽位，再从后台闸门把真实任务提交到 centralQueue。
    // 这样既不会超过「总槽位 - 交互保留」，也能在交互不足时使用全部后台槽位。
    return this.backgroundGate.add(
      () => this.centralQueue.add(wrapped, { priority: PRIORITY.background }),
      { priority: PRIORITY.background },
    ) as Promise<unknown>
  }

  /** 当前积压任务数 = 排队中 + 运行中（供 /api/stats 展示） */
  queuedCount(): number {
    return (
      this.centralQueue.size +
      this.centralQueue.pending +
      this.backgroundGate.size
    )
  }

  /** 等待队列彻底空闲（排队与运行都归零） */
  onIdle(): Promise<void> {
    return Promise.all([this.backgroundGate.onIdle(), this.centralQueue.onIdle()]).then(() => undefined)
  }

  /** 当前正在运行的任务数（单测断言并发不变量用） */
  get runningCount(): number {
    return this.centralQueue.pending
  }

  /** 当前后台并发上限 */
  get backgroundLimit(): number {
    return this.backgroundGate.concurrency
  }

  /** 动态调整后台并发上限：只影响之后派发的后台任务，不抢占已在运行的任务 */
  setBackgroundConcurrency(n: number): void {
    const maxBackground = Math.max(1, this.totalConcurrency - this.interactiveReserved)
    this.backgroundGate.concurrency = Math.max(1, Math.min(maxBackground, Math.floor(n)))
  }

  /** F-02 轻量版：记录一次因客户端断开被跳过（未开始生成）的请求 */
  registerCancelled(): void {
    this.cancelledCount++
  }

  /** 队列指标快照，供 /api/stats 与诊断 */
  metrics(): ThumbnailQueueMetrics {
    return {
      running: this.centralQueue.pending,
      interactiveRunning: this.interactiveRunningCount,
      interactiveWaiting: this.interactiveWaitingCount,
      cancelled: this.cancelledCount,
      backgroundLimit: this.backgroundGate.concurrency,
      backgroundRunning: Math.max(0, this.centralQueue.pending - this.interactiveRunningCount),
    }
  }

  /** 仅供测试/诊断：固定留给交互的槽位 */
  get reservedInteractiveSlots(): number {
    return this.interactiveReserved
  }

  /** 仅供诊断：总并发 */
  get totalSlots(): number {
    return this.totalConcurrency
  }

  /** 清空「已跳过」统计（不再用于切库：切库已不重置全局队列） */
  resetCounters(): void {
    this.cancelledCount = 0
  }
}