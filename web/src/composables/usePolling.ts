/**
 * 轮询：按间隔反复执行一个异步任务，任务自己决定还要不要继续。
 *
 * 改造前 6 处各写一套 `setInterval` + `clearInterval` + `let timer: number | undefined`，
 * 每处都要自己记得在 `onBeforeUnmount` 里清、在错误分支里清、在成功分支里清。
 * 漏一个的直接后果是「组件已卸载，定时器还在拉接口」，或者更隐蔽的
 * 「任务已结束，界面停在『正在进行』」。
 *
 * 三个刻意的设计：
 *
 * 1. **递归 setTimeout，不用 setInterval。** 一次请求可能比间隔长（后端在扫描时
 *    `/api/stats` 偶发 1.5s+），`setInterval` 会让请求堆积，回来后乱序覆盖状态；
 *    递归则天然串行——这一轮结束了才排下一轮。
 * 2. **防重入。** 即使调用方在别处也调了 start，正在跑的那一轮不会被叠上来。
 * 3. **任务返回 `false` 即停。** 这是调用方最常见的需求（「轮询到不再 running 为止」），
 *    让它成为一个返回值而不是「记得在某处调 stop」，是这套封装能真正减代码的原因。
 *
 * 错误不被吞掉也不被放大：抛出的异常会在本轮结束时记录并继续下一轮，
 * 因为这里所有场景（认证、对齐、导入、迁移、存储状态）的共同点是
 * 「一次拉取失败不代表任务结束，下次再试」。真要中止，让任务自己返回 `false`。
 */
import { onScopeDispose, ref, type Ref } from 'vue'

export interface PollingOptions {
  /** 间隔毫秒（默认 1000）；可传函数在每轮重新计算，用于按任务状态自适应降频/升频 */
  interval?: number | (() => number)
  /** start 后是否立刻执行一轮（默认 true；false 时等第一个间隔） */
  immediate?: boolean
  /** 每次任务抛错时回调，便于调用方只对「连续失败」做提示 */
  onError?: (err: unknown) => void
}

export interface PollingHandle {
  /** 开始（重复调用无副作用） */
  start: () => void
  /** 停止（幂等） */
  stop: () => void
  /** 是否在轮询中（只读，模板里可直接用） */
  active: Readonly<Ref<boolean>>
}

export function usePolling(
  task: () => Promise<boolean | void> | boolean | void,
  options: PollingOptions = {},
): PollingHandle {
  const interval = options.interval ?? 1000
  const immediate = options.immediate ?? true

  const active = ref(false)
  let timer: number | undefined
  /** 防重入：正在跑的那一轮没结束，新的 start 不会插队 */
  let running = false
  /** 代际号：stop 之后，上一代尚未返回的那一轮不得再排下一轮（否则会「复活」） */
  let generation = 0

  function clearTimer(): void {
    if (timer !== undefined) {
      window.clearTimeout(timer)
      timer = undefined
    }
  }

  function nextDelay(): number {
    const raw = typeof interval === 'function' ? interval() : interval
    return Number.isFinite(raw) && raw >= 0 ? raw : 1000
  }

  function schedule(gen: number): void {
    if (gen !== generation || !active.value) return
    timer = window.setTimeout(() => void tick(gen), nextDelay())
  }

  async function tick(gen: number): Promise<void> {
    if (gen !== generation || !active.value) return
    if (running) {
      // 上一轮还在（通常不会发生，因为下一轮只在上一轮结束后才排），跳过本轮
      schedule(gen)
      return
    }
    running = true
    let keepGoing = true
    try {
      const verdict = await task()
      if (verdict === false) keepGoing = false
    } catch (err) {
      options.onError?.(err)
      // 保持继续：一次失败不等于任务结束
    } finally {
      running = false
    }
    if (!keepGoing) {
      stop()
      return
    }
    schedule(gen)
  }

  function start(): void {
    if (active.value) return
    active.value = true
    const gen = ++generation
    if (immediate) void tick(gen)
    else schedule(gen)
  }

  function stop(): void {
    if (!active.value && timer === undefined) return
    active.value = false
    generation++
    clearTimer()
  }

  // 组件卸载 / effect scope 销毁时自动停：这条是「不再需要每个组件手写 onBeforeUnmount」的关键
  onScopeDispose(stop)

  return { start, stop, active }
}

/**
 * 秒表：从 0 每秒 +1（导入/检查的已用时间）。
 *
 * 单独一个而不是让调用方用 usePolling：它的语义是「纯计时」，没有拉取、没有失败，
 * 用轮询来表达会让人以为每次 tick 都在发请求。
 */
export function useTicker(interval = 1000): { seconds: Ref<number>; start: () => void; stop: () => void } {
  const seconds = ref(0)
  let timer: number | undefined
  function stop(): void {
    if (timer !== undefined) {
      window.clearInterval(timer)
      timer = undefined
    }
  }
  function start(): void {
    stop()
    timer = window.setInterval(() => {
      seconds.value += 1
    }, interval)
  }
  onScopeDispose(stop)
  return { seconds, start, stop }
}

/**
 * 倒计时：从 `from` 每秒 -1，到 0 自动停。
 *
 * 「等待后端自动重试」这类场景要把剩余秒数显示出来，否则用户只能看到一个不动的
 * 「稍后重试」，会以为卡住了。清零即停，不需要调用方再判一次。
 */
export function useCountdown(
  from: number,
  interval = 1000,
): {
  remaining: Ref<number>
  start: (next?: number) => void
  stop: () => void
} {
  const remaining = ref(from)
  let timer: number | undefined

  function stop(): void {
    if (timer !== undefined) {
      window.clearInterval(timer)
      timer = undefined
    }
  }

  function start(next?: number): void {
    stop()
    remaining.value = next ?? from
    timer = window.setInterval(() => {
      remaining.value = Math.max(0, remaining.value - 1)
      if (remaining.value === 0) stop()
    }, interval)
  }

  onScopeDispose(stop)
  return { remaining, start, stop }
}
