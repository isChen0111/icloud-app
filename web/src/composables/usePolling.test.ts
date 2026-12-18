/**
 * usePolling：递归定时与函数式间隔（按状态动态调整轮询频率）
 *
 * 存储页空闲 5 秒、迁移中 2 秒复用同一套轮询；这里钉住每轮重新求值间隔、
 * 防重入以及 stop/卸载后不再排下一轮。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { effectScope } from 'vue'
import { usePolling } from './usePolling'

describe('usePolling', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('函数式 interval 每轮重新求值：状态变化后下一轮自动换间隔', async () => {
    vi.useFakeTimers()
    let busy = true
    let runs = 0
    const scope = effectScope()
    const polling = scope.run(() =>
      usePolling(
        () => {
          runs += 1
          busy = !busy
        },
        { interval: () => (busy ? 2000 : 5000), immediate: false },
      ),
    )!

    polling.start()
    await vi.advanceTimersByTimeAsync(1999)
    expect(runs).toBe(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(runs).toBe(1) // 第一轮：busy=true → 间隔 2000，跑完 busy=false

    await vi.advanceTimersByTimeAsync(4999)
    expect(runs).toBe(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(runs).toBe(2) // 第二轮按新状态等 5000，跑完 busy=true

    await vi.advanceTimersByTimeAsync(1999)
    expect(runs).toBe(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(runs).toBe(3) // 又回到 2000

    polling.stop()
    await vi.advanceTimersByTimeAsync(20_000)
    expect(runs).toBe(3)
    scope.stop()
  })

  it('任务返回 false 即停，不再排下一轮', async () => {
    vi.useFakeTimers()
    let runs = 0
    const scope = effectScope()
    const polling = scope.run(() =>
      usePolling(
        () => {
          runs += 1
          return false
        },
        { interval: 1000, immediate: false },
      ),
    )!

    polling.start()
    await vi.advanceTimersByTimeAsync(1000)
    expect(runs).toBe(1)
    expect(polling.active.value).toBe(false)
    await vi.advanceTimersByTimeAsync(5000)
    expect(runs).toBe(1)
    scope.stop()
  })
})
