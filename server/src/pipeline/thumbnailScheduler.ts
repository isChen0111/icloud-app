/**
 * 缩略图任务调度器（弹性共享预算版，2026-12-21）
 *
 * 底层由 core/resourceScheduler.ts 的统一调度器提供：
 *   - 交互缩略图走 interactive 队列，最高优先级、受总预算约束（默认不固定保留）；
 *   - 后台缩略图走 thumbnail-background 队列，与 scan 共用共享弹性池；
 *   - 后台缩略图最多使用「共享池当前额度」，扫描等待时优先拿下一个空位；
 *   - 运行中总任务数永不超过总计算预算，后台（扫描 + 后台缩略图）永不超过共享池额度；
 *   - 固定交互保留能力保留（interactiveReserved 默认 0），预留给未来动态保留升级。
 *
 * 本类保留原有对外接口（submit / metrics / queuedCount / onIdle / setBackgroundConcurrency），
 * 主要给 pipeline/queue.ts 与既有单测使用；独立构造时默认创建一个只管理缩略图的调度器，
 * 传入 `scheduler` 时复用进程级共享实例（让扫描与缩略图共享预算）。
 */
import { ResourceScheduler } from '../core/resourceScheduler.js'

export interface ThumbnailSchedulerOptions {
  /** 总计算预算（后台 + 交互同时运行的任务总数上限） */
  concurrency: number
  /** 固定留给交互任务的额度（默认 0 = 不固定保留，后台可占满全部额度；预留给动态保留升级） */
  interactiveReserved?: number
  /** 共享池初始额度（默认 = concurrency - interactiveReserved） */
  backgroundConcurrency?: number
  /** 可选：复用外部共享调度器（由 queue.ts 传入进程级单例） */
  scheduler?: ResourceScheduler
}

export interface ThumbnailQueueMetrics {
  /** 当前正在运行的缩略图任务总数（后台 + 交互） */
  running: number
  /** 正在运行的交互任务数（浏览中照片的生成请求） */
  interactiveRunning: number
  /** 排队等待的交互任务数 */
  interactiveWaiting: number
  /** 因客户端断开被跳过的请求累计数 */
  cancelled: number
  /** 当前共享池额度（扫描 + 后台缩略图；兼容旧字段名 backgroundLimit） */
  backgroundLimit: number
  /** 当前后台缩略图运行数 */
  backgroundRunning: number
  /** 共享池（扫描 + 后台缩略图）当前运行数与等待数 */
  sharedRunning: number
  scanRunning: number
  scanWaiting: number
}

export class ThumbnailScheduler {
  private readonly scheduler: ResourceScheduler
  private readonly totalConcurrency: number
  private readonly interactiveReserved: number
  private cancelledCount = 0

  constructor(options: ThumbnailSchedulerOptions) {
    if (options.scheduler) {
      this.scheduler = options.scheduler
    } else {
      const total = Math.max(1, Math.floor(options.concurrency))
      const reserved = Math.max(
        0,
        Math.min(Math.max(0, total - 1), Math.floor(options.interactiveReserved ?? 0)),
      )
      const maxBackground = Math.max(1, total - reserved)
      const initialBackground = Math.max(
        1,
        Math.min(maxBackground, Math.floor(options.backgroundConcurrency ?? maxBackground)),
      )
      this.scheduler = new ResourceScheduler({
        totalCapacity: total,
        interactiveReserved: reserved,
        sharedMin: 1,
        sharedInitial: initialBackground,
        sharedMax: maxBackground,
        scanMaxConcurrent: 0,
        thumbnailBackgroundMax: maxBackground,
      })
    }
    this.totalConcurrency = this.scheduler.totalCapacity
    this.interactiveReserved = this.scheduler.interactiveReserved
  }

  /**
   * 提交一个缩略图任务。
   * - interactive：最高优先级，默认不固定保留，等待下一个空位时优先派发；
   * - background：与扫描共用共享池，等待扫描让出空位。
   */
  submit(job: () => Promise<unknown>, priority: 'interactive' | 'background'): Promise<unknown> {
    return this.scheduler.submit(job, priority === 'interactive' ? 'interactive' : 'thumbnail-background')
  }

  /** 当前缩略图积压数 = 排队中 + 运行中（不含扫描） */
  queuedCount(): number {
    return this.scheduler.queuedThumbnailCount()
  }

  /** 等待缩略图队列彻底空闲（排队与运行都归零；不等待扫描） */
  onIdle(): Promise<void> {
    return this.scheduler.waitForThumbnailsIdle()
  }

  /** 当前正在运行的缩略图任务数（后台 + 交互） */
  get runningCount(): number {
    const snap = this.scheduler.snapshot()
    return snap.running.interactive + snap.running.thumbnailBackground
  }

  /** 当前共享池额度（兼容旧字段：backgroundLimit） */
  get backgroundLimit(): number {
    return this.scheduler.currentSharedCapacity
  }

  /** 动态调整共享池额度：只影响之后派发，不抢占已在运行的任务 */
  setBackgroundConcurrency(n: number): void {
    this.scheduler.setSharedCapacity(n)
  }

  /** F-02 轻量版：记录一次因客户端断开被跳过（未开始生成）的请求 */
  registerCancelled(): void {
    this.cancelledCount++
  }

  /** 队列指标快照，供 /api/stats 与诊断 */
  metrics(): ThumbnailQueueMetrics {
    const snap = this.scheduler.snapshot()
    return {
      running: snap.running.interactive + snap.running.thumbnailBackground,
      interactiveRunning: snap.running.interactive,
      interactiveWaiting: snap.waiting.interactive,
      cancelled: this.cancelledCount,
      backgroundLimit: snap.sharedCapacity,
      backgroundRunning: snap.running.thumbnailBackground,
      sharedRunning: snap.running.scan + snap.running.thumbnailBackground,
      scanRunning: snap.running.scan,
      scanWaiting: snap.waiting.scan,
    }
  }

  /** 仅供测试/诊断：固定留给交互的额度（默认 0） */
  get reservedInteractiveSlots(): number {
    return this.interactiveReserved
  }

  /** 仅供诊断：总计算预算 */
  get totalSlots(): number {
    return this.totalConcurrency
  }

  /** 清空「已跳过」统计 */
  resetCounters(): void {
    this.cancelledCount = 0
  }
}
