import test from 'node:test'
import assert from 'node:assert/strict'
import {
  WatcherScheduler,
  DEFAULT_DEBOUNCE_MS,
  DEFAULT_MAX_DEBOUNCE_MS,
  type DispatchInfo,
  type SchedulerClock,
} from './watcherScheduler.js'

interface FakeTimer {
  id: number
  at: number
  fn: () => void
}

class FakeClock implements SchedulerClock {
  nowMs = 0
  private nextId = 1
  private timers = new Map<number, FakeTimer>()

  now(): number {
    return this.nowMs
  }

  setTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
    const id = this.nextId++
    this.timers.set(id, { id, at: this.nowMs + Math.max(0, ms), fn })
    return id as unknown as ReturnType<typeof setTimeout>
  }

  clearTimeout(handle: ReturnType<typeof setTimeout>): void {
    this.timers.delete(handle as unknown as number)
  }

  pendingCount(): number {
    return this.timers.size
  }

  advance(ms: number): void {
    const target = this.nowMs + ms
    for (;;) {
      let due: FakeTimer | null = null
      for (const t of this.timers.values()) {
        if (t.at > target) continue
        if (!due || t.at < due.at || (t.at === due.at && t.id < due.id)) due = t
      }
      if (!due) break
      this.timers.delete(due.id)
      this.nowMs = due.at
      due.fn()
    }
    this.nowMs = target
  }
}

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

function deferred<T = void>(): {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (err: unknown) => void
} {
  let resolve!: (value: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeScheduler(overrides: Partial<ConstructorParameters<typeof WatcherScheduler>[0]> = {}): {
  clock: FakeClock
  scheduler: WatcherScheduler
  calls: DispatchInfo[]
} {
  const clock = new FakeClock()
  const calls: DispatchInfo[] = []
  const scheduler = new WatcherScheduler({
    clock,
    isScanBusy: () => false,
    waitForScanIdle: () => Promise.resolve(),
    dispatch: async (info) => {
      calls.push(info)
    },
    minIntervalMs: () => 0,
    ...overrides,
  })
  return { clock, scheduler, calls }
}

test('watcherScheduler：连续事件只在静默后派发一轮，并合并事件数与原因', async () => {
  const { clock, scheduler, calls } = makeScheduler()
  scheduler.markDirty('file-settled')
  clock.advance(500)
  scheduler.markDirty('file-settled')
  scheduler.markDirty('directory')
  clock.advance(DEFAULT_DEBOUNCE_MS - 1)
  await flush()
  assert.equal(calls.length, 0, '静默窗口未满不派发')

  clock.advance(1)
  await flush()
  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.events, 3)
  assert.deepEqual(calls[0]?.reasons.sort(), ['directory', 'file-settled'])
  assert.equal(calls[0]?.followUp, false)
  assert.equal(scheduler.snapshot().inFlight, false)
})

test('watcherScheduler：扫描期间到达的多个事件只合并成一轮补扫', async () => {
  const gate = deferred<void>()
  const calls: DispatchInfo[] = []
  const clock = new FakeClock()
  const scheduler = new WatcherScheduler({
    clock,
    minIntervalMs: () => 0,
    isScanBusy: () => false,
    waitForScanIdle: () => Promise.resolve(),
    dispatch: async (info) => {
      calls.push(info)
      if (calls.length === 1) await gate.promise
    },
  })

  scheduler.markDirty('file-settled')
  clock.advance(DEFAULT_DEBOUNCE_MS)
  await flush()
  assert.equal(calls.length, 1)
  assert.equal(scheduler.snapshot().inFlight, true)

  // 扫描进行中来了多个事件
  scheduler.markDirty('file-settled')
  scheduler.markDirty('file-settled')
  scheduler.markDirty('unlink')
  clock.advance(DEFAULT_DEBOUNCE_MS)
  await flush()
  assert.equal(calls.length, 1, '扫描未结束不能并发派发第二轮')
  assert.equal(scheduler.snapshot().dirty, true)

  gate.resolve()
  await flush()
  clock.advance(DEFAULT_DEBOUNCE_MS)
  await flush()
  assert.equal(calls.length, 2, '扫描结束后只补一轮')
  assert.equal(calls[1]?.events, 3)
  assert.equal(calls[1]?.followUp, true)
  assert.equal(scheduler.snapshot().dirty, false)

  // 没有新事件不再派发
  clock.advance(60_000)
  await flush()
  assert.equal(calls.length, 2)
})

test('watcherScheduler：持续事件流达到最大等待时间后强制派发，不会饿死', async () => {
  const { clock, scheduler, calls } = makeScheduler()
  scheduler.markDirty('file-settled')
  for (let elapsed = 0; elapsed < DEFAULT_MAX_DEBOUNCE_MS; elapsed += 500) {
    clock.advance(500)
    if (elapsed + 500 < DEFAULT_MAX_DEBOUNCE_MS) scheduler.markDirty('file-settled')
  }
  await flush()
  assert.equal(calls.length, 1, '最多等 5 秒就应派发')
  assert.equal(clock.now(), DEFAULT_MAX_DEBOUNCE_MS)
})

test('watcherScheduler：其他扫描忙碌时等待空闲通知，不启动定时轮询', async () => {
  const idle = deferred<void>()
  let busy = true
  let waitCalls = 0
  const { clock, scheduler, calls } = makeScheduler({
    isScanBusy: () => busy,
    waitForScanIdle: () => {
      waitCalls++
      return idle.promise
    },
  })

  scheduler.markDirty('unlink')
  clock.advance(DEFAULT_DEBOUNCE_MS)
  await flush()
  assert.equal(calls.length, 0)
  assert.equal(waitCalls, 1)
  assert.equal(scheduler.snapshot().waitingIdle, true)

  // 等待期间没有遗留轮询定时器
  clock.advance(30_000)
  await flush()
  assert.equal(waitCalls, 1)
  assert.equal(clock.pendingCount(), 0)

  busy = false
  idle.resolve()
  await flush()
  assert.equal(calls.length, 1, '扫描空闲后只派发一轮')
  assert.equal(waitCalls, 1)
})

test('watcherScheduler：遵循最小派发间隔，用单个 wake 定时器补足等待', async () => {
  const { clock, scheduler, calls } = makeScheduler({ minIntervalMs: () => 5000 })
  scheduler.markDirty('file-settled')
  clock.advance(DEFAULT_DEBOUNCE_MS)
  await flush()
  assert.equal(calls.length, 1)
  assert.equal(clock.now(), 1500)

  scheduler.markDirty('file-settled')
  clock.advance(DEFAULT_DEBOUNCE_MS)
  await flush()
  assert.equal(calls.length, 1, '距上次派发不足 5 秒需继续等待')
  assert.equal(clock.now(), 3000)

  clock.advance(3500)
  await flush()
  assert.equal(calls.length, 2)
  assert.equal(clock.now(), 6500, '恰好在上次派发（1500）后 5 秒派发')
})

test('watcherScheduler：派发失败后释放 inFlight，后续事件仍能正常派发', async () => {
  const errors: unknown[] = []
  let failFirst = true
  const { clock, scheduler, calls } = makeScheduler({
    dispatch: async (info) => {
      calls.push(info)
      if (failFirst) {
        failFirst = false
        throw new Error('boom')
      }
    },
    onError: (err) => errors.push(err),
  })

  scheduler.markDirty('file-settled')
  clock.advance(DEFAULT_DEBOUNCE_MS)
  await flush()
  await flush()
  assert.equal(calls.length, 1)
  assert.equal(errors.length, 1)
  assert.equal(scheduler.snapshot().inFlight, false)

  scheduler.markDirty('file-settled')
  clock.advance(DEFAULT_DEBOUNCE_MS)
  await flush()
  assert.equal(calls.length, 2)
})

test('watcherScheduler：dispose 清理定时器与 dirty，在途完成不再补扫', async () => {
  const gate = deferred<void>()
  const calls: DispatchInfo[] = []
  const clock = new FakeClock()
  const scheduler = new WatcherScheduler({
    clock,
    minIntervalMs: () => 0,
    isScanBusy: () => false,
    waitForScanIdle: () => Promise.resolve(),
    dispatch: async (info) => {
      calls.push(info)
      await gate.promise
    },
  })

  scheduler.markDirty('file-settled')
  clock.advance(DEFAULT_DEBOUNCE_MS)
  await flush()
  assert.equal(calls.length, 1)

  scheduler.markDirty('file-settled')
  scheduler.dispose()
  assert.equal(clock.pendingCount(), 0)

  gate.resolve()
  await flush()
  clock.advance(60_000)
  await flush()
  assert.equal(calls.length, 1)
  assert.equal(scheduler.snapshot().dirty, false)
})

test('watcherScheduler：remove 后 markDirty 被忽略', async () => {
  const { clock, scheduler, calls } = makeScheduler()
  scheduler.dispose()
  scheduler.markDirty('file-settled')
  clock.advance(60_000)
  await flush()
  assert.equal(calls.length, 0)
})
