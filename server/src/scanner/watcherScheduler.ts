/**
 * watcher 扫描调度状态机（不依赖 fs / DB，可注入时钟做单测）
 *
 * 目标：同一监听会话同一时刻最多一轮 watcher 扫描；扫描进行中或已有其他扫描排队时，
 * 新事件只累积成 dirty，等扫描空闲后合并成最多一轮补扫；不靠定时器链轮询重试。
 */

export interface SchedulerClock {
  now(): number
  setTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout>
  clearTimeout(handle: ReturnType<typeof setTimeout>): void
}

const realClock: SchedulerClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle),
}

export interface DispatchInfo {
  /** 本次派发前累计合并的事件数 */
  events: number
  /** 触发原因（去重后的列表，仅用于日志/诊断） */
  reasons: string[]
  /** 本会话是否已经派发过至少一轮（true = 这是扫描后合并的补扫） */
  followUp: boolean
}

export interface WatcherSchedulerDeps {
  /** 事件静默多久后派发（默认 1500ms） */
  debounceMs?: number
  /** 从首次事件起最多延迟多久必须派发一次（默认 5000ms） */
  maxDebounceMs?: number
  /** 最小派发间隔（读取 config.scanMinIntervalMs，调用时实时取值） */
  minIntervalMs: () => number
  /** 全局扫描是否正忙（执行中或已排队） */
  isScanBusy: () => boolean
  /** 全局扫描空闲通知（忙时挂起一次，不轮询） */
  waitForScanIdle: () => Promise<void>
  /** 真正派发一轮扫描；Promise 结束时释放 inFlight，并处理期间累积的 dirty */
  dispatch: (info: DispatchInfo) => Promise<void>
  /** 派发失败日志回调 */
  onError?: (err: unknown) => void
  clock?: SchedulerClock
}

export const DEFAULT_DEBOUNCE_MS = 1500
export const DEFAULT_MAX_DEBOUNCE_MS = 5000

/** 距允许下一次派发还要等多久（毫秒，0 = 立刻可以） */
export function throttleWait(now: number, lastDispatchAt: number, minIntervalMs: number): number {
  if (minIntervalMs <= 0 || lastDispatchAt <= 0) return 0
  return Math.max(0, minIntervalMs - (now - lastDispatchAt))
}

export class WatcherScheduler {
  private readonly debounceMs: number
  private readonly maxDebounceMs: number
  private readonly deps: WatcherSchedulerDeps
  private readonly clock: SchedulerClock

  private disposed = false
  private dirty = false
  private firstDirtyAt = 0
  private lastEventAt = 0
  private eventCount = 0
  private reasons = new Set<string>()

  private timer: ReturnType<typeof setTimeout> | null = null
  private wakeTimer: ReturnType<typeof setTimeout> | null = null
  private inFlight = false
  private waitingIdle = false
  private lastDispatchAt = 0
  private dispatchCount = 0

  constructor(deps: WatcherSchedulerDeps) {
    this.deps = deps
    this.clock = deps.clock ?? realClock
    this.debounceMs = deps.debounceMs ?? DEFAULT_DEBOUNCE_MS
    this.maxDebounceMs = deps.maxDebounceMs ?? DEFAULT_MAX_DEBOUNCE_MS
  }

  /** 登记一次变更事件：只累积 dirty 与原因，不额外创建定时器 */
  markDirty(reason: string): void {
    if (this.disposed) return
    const now = this.clock.now()
    if (!this.dirty) {
      this.dirty = true
      this.firstDirtyAt = now
    }
    this.lastEventAt = now
    this.eventCount++
    this.reasons.add(reason)
    this.scheduleTimerIfNeeded()
  }

  private nextDelay(): number {
    const now = this.clock.now()
    const quietLeft = Math.max(0, this.debounceMs - (now - this.lastEventAt))
    const hardLeft = Math.max(0, this.maxDebounceMs - (now - this.firstDirtyAt))
    return Math.min(quietLeft, hardLeft)
  }

  private scheduleTimerIfNeeded(): void {
    if (this.disposed || !this.dirty || this.timer) return
    this.scheduleTimer(this.nextDelay())
  }

  private scheduleTimer(delay: number): void {
    this.timer = this.clock.setTimeout(
      () => {
        this.timer = null
        this.onTimer()
      },
      Math.max(0, delay),
    )
  }

  private onTimer(): void {
    if (this.disposed || !this.dirty) return
    const delay = this.nextDelay()
    if (delay > 0) {
      this.scheduleTimer(delay)
      return
    }
    this.requestDispatch()
  }

  private requestDispatch(): void {
    if (this.disposed || !this.dirty || this.inFlight) return

    if (this.deps.isScanBusy()) {
      if (!this.waitingIdle) {
        this.waitingIdle = true
        Promise.resolve()
          .then(() => this.deps.waitForScanIdle())
          .then(
            () => {
              this.waitingIdle = false
              if (!this.disposed) this.requestDispatch()
            },
            (err: unknown) => {
              this.waitingIdle = false
              if (!this.disposed) this.deps.onError?.(err)
            },
          )
      }
      return
    }

    const wait = throttleWait(this.clock.now(), this.lastDispatchAt, this.deps.minIntervalMs())
    if (wait > 0) {
      if (!this.wakeTimer) {
        this.wakeTimer = this.clock.setTimeout(() => {
          this.wakeTimer = null
          this.requestDispatch()
        }, wait)
      }
      return
    }

    const info: DispatchInfo = {
      events: this.eventCount,
      reasons: [...this.reasons],
      followUp: this.dispatchCount > 0,
    }
    this.dirty = false
    this.firstDirtyAt = 0
    this.lastEventAt = 0
    this.eventCount = 0
    this.reasons = new Set()
    this.dispatchCount++
    this.inFlight = true
    this.lastDispatchAt = this.clock.now()

    Promise.resolve()
      .then(() => this.deps.dispatch(info))
      .then(
        () => undefined,
        (err: unknown) => {
          this.deps.onError?.(err)
        },
      )
      .finally(() => {
        this.inFlight = false
        // 扫描期间又来事件：dirty 保留，等防抖/最大等待到期后再请求派发（最多一轮补扫）
        if (!this.disposed && this.dirty) this.scheduleTimerIfNeeded()
      })
  }

  /** 停止会话：清掉所有定时器与 dirty；在途 Promise 的收尾不再排下一轮 */
  dispose(): void {
    this.disposed = true
    if (this.timer) {
      this.clock.clearTimeout(this.timer)
      this.timer = null
    }
    if (this.wakeTimer) {
      this.clock.clearTimeout(this.wakeTimer)
      this.wakeTimer = null
    }
    this.dirty = false
    this.eventCount = 0
    this.reasons.clear()
  }

  /** 测试与诊断 */
  snapshot(): { dirty: boolean; inFlight: boolean; waitingIdle: boolean; dispatchCount: number } {
    return {
      dirty: this.dirty,
      inFlight: this.inFlight,
      waitingIdle: this.waitingIdle,
      dispatchCount: this.dispatchCount,
    }
  }
}
