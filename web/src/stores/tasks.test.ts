/**
 * 任务 store 的单测（阶段 5-1 收尾）
 *
 * 这个 store 是前端唯一的 /api/stats 轮询源，出错的表现都很「安静」：
 * 定时器停了顶栏就不动、取消后立刻掉回空闲档就看不到收尾进度、
 * 写回的状态被一个更早发出、更晚到达的响应盖掉就出现「点了取消又变回运行中」。
 * 所以这里守四类不变量：
 *
 *   ① **间隔自适应**：离线 5s（连续失败 10 次后退到 15s）、空闲 15s、
 *      有任务或弹窗订阅 1.5s —— 每轮重新求值，不是启动时定死；
 *   ② **取消语义**：`cancelled` 但 `finishedAt` 为空仍算「在跑」。后端只置状态，
 *      真正收尾（含随后那次扫描）要等流水线退出循环，此时掉回空闲档会看不到进度；
 *   ③ **写回不被覆盖**：动作返回值写回后，期间发出、之后才到的旧快照必须丢弃，
 *      并很快补拉一次（300ms）；
 *   ④ **扫描基线与库切换**：热切换库后首个终态快照要重建照片墙，同一库同一 runId
 *      不许重复重建。
 *
 * 测法：mock 掉 `api/client`，用真实 store 的公开方法驱动；定时器全部用假时间，
 * 断言「过多久调了一次」而不是「等一会儿看有没有调」—— 后者在 CI 上会飘。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import type { Stats, SyncState, SyncStateLite } from '../types'

vi.mock('../api/client', () => ({
  fetchStats: vi.fn(),
  // applySnapshot 会顺手让照片墙刷新；形状要对（`fetchDates` 回 `{ items: [] }`），
  // 写成 `{ months: [] }` 会在 reduce 处抛错，用例照样过但刷一屏 stderr
  fetchAssets: vi.fn(async () => ({ items: [], hasMore: false })),
  fetchDates: vi.fn(async () => ({ items: [] })),
  startSync: vi.fn(),
  cancelSync: vi.fn(),
  startLocalImport: vi.fn(),
  cancelImport: vi.fn(),
  setThumbLibrary: vi.fn(),
}))

import { cancelImport, cancelSync, fetchAssets, fetchStats, startSync } from '../api/client'
import {
  ACTIVE_INTERVAL_MS,
  IDLE_INTERVAL_MS,
  OFFLINE_INTERVAL_MS,
  OFFLINE_SLOW_AFTER,
  useTaskStore,
} from '../stores/tasks'
import { makeStats } from '../test/fixtures'

const mockFetchStats = vi.mocked(fetchStats)
const mockFetchAssets = vi.mocked(fetchAssets)
const mockStartSync = vi.mocked(startSync)
const mockCancelSync = vi.mocked(cancelSync)
const mockCancelImport = vi.mocked(cancelImport)

/** 动作接口回的是不含 log 的 lite 形态，store 自己补 log —— 这里按真实形态造 */
function lite(sync: SyncState): SyncStateLite {
  const { log: _log, ...rest } = sync
  return rest
}

function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

function setHidden(value: boolean): void {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => value })
}

let store: ReturnType<typeof useTaskStore>

beforeEach(() => {
  vi.useFakeTimers()
  setActivePinia(createPinia())
  mockFetchStats.mockReset()
  mockFetchAssets.mockClear()
  mockFetchStats.mockResolvedValue(makeStats())
  store = useTaskStore()
})

afterEach(() => {
  store.stop()
  delete (document as unknown as { hidden?: boolean }).hidden
  vi.useRealTimers()
  vi.restoreAllMocks()
})

/** 拉一份快照落地（走真实 refresh → applySnapshot 路径） */
async function load(stats: Stats): Promise<void> {
  mockFetchStats.mockResolvedValueOnce(stats)
  await store.refresh({ force: true })
}

describe('轮询间隔自适应', () => {
  it('没有快照时按离线档重试', () => {
    expect(store.online).toBe(false)
    expect(store.pollInterval).toBe(OFFLINE_INTERVAL_MS)
  })

  it('在线空闲 → 15s，有任务在跑 → 1.5s', async () => {
    await load(makeStats())
    expect(store.pollInterval).toBe(IDLE_INTERVAL_MS)

    await load(makeStats({ scan: { status: 'scanning' } }))
    expect(store.pollInterval).toBe(ACTIVE_INTERVAL_MS)

    await load(makeStats({ sync: { status: 'waiting_retry' } }))
    expect(store.hasActiveTask).toBe(true)
    expect(store.pollInterval).toBe(ACTIVE_INTERVAL_MS)

    await load(makeStats({ thumbnails: { status: 'preparing' } }))
    expect(store.pollInterval).toBe(ACTIVE_INTERVAL_MS)
  })

  it('弹窗订阅期间提到 1.5s，释放后回空闲档', async () => {
    await load(makeStats())
    const release = store.subscribe()
    expect(store.subscriberCount).toBe(1)
    expect(store.pollInterval).toBe(ACTIVE_INTERVAL_MS)

    release()
    release() // 重复释放不应把计数减成负数
    expect(store.subscriberCount).toBe(0)
    expect(store.pollInterval).toBe(IDLE_INTERVAL_MS)
  })

  it('连续失败放宽：不到 10 次仍是 5s，到 10 次退到 15s', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    mockFetchStats.mockRejectedValue(new Error('ECONNREFUSED'))

    for (let i = 0; i < OFFLINE_SLOW_AFTER - 1; i += 1) await store.refresh({ force: true })
    expect(store.failures).toBe(OFFLINE_SLOW_AFTER - 1)
    expect(store.pollInterval).toBe(OFFLINE_INTERVAL_MS)

    await store.refresh({ force: true })
    expect(store.failures).toBe(OFFLINE_SLOW_AFTER)
    expect(store.pollInterval).toBe(IDLE_INTERVAL_MS)

    // 失败不清空快照：顶栏计数不该因为一次抖动闪成「等待后端启动…」
    expect(store.online).toBe(false)
  })

  it('定时器真的按间隔走：空闲 15s 一轮，任务出现后立刻提到 1.5s', async () => {
    store.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(mockFetchStats).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(IDLE_INTERVAL_MS - 1)
    expect(mockFetchStats).toHaveBeenCalledTimes(1)
    mockFetchStats.mockResolvedValue(makeStats({ scan: { status: 'scanning' } }))
    await vi.advanceTimersByTimeAsync(1)
    expect(mockFetchStats).toHaveBeenCalledTimes(2)

    // 上一轮看到扫描在跑 → 下一轮不再是 15s
    await vi.advanceTimersByTimeAsync(ACTIVE_INTERVAL_MS)
    expect(mockFetchStats).toHaveBeenCalledTimes(3)
  })
})

describe('取消语义', () => {
  it('导入已取消但未写 finishedAt：仍算在跑，保持活跃档', async () => {
    await load(makeStats({ import: { status: 'running', phase: 'copying' } }))
    const cancelled = { ...makeStats().import, status: 'cancelled' as const, cancelRequested: true }
    mockCancelImport.mockResolvedValueOnce({ ok: true, import: cancelled })

    const next = await store.cancelImport(1)
    expect(next.status).toBe('cancelled')
    expect(store.importBusy).toBe(true)
    expect(store.hasActiveTask).toBe(true)
    expect(store.pollInterval).toBe(ACTIVE_INTERVAL_MS)

    // 收尾写完 finishedAt 才算真的结束
    await load(
      makeStats({
        import: { status: 'cancelled', cancelRequested: true, finishedAt: '2026-12-14T00:00:00Z' },
      }),
    )
    expect(store.importBusy).toBe(false)
    expect(store.pollInterval).toBe(IDLE_INTERVAL_MS)
  })

  it('取消同步保留已有日志（用户常要回看），状态写回为 cancelled', async () => {
    await load(makeStats({ sync: { status: 'running', log: ['下载中 1/9', '下载中 2/9'] } }))
    mockCancelSync.mockResolvedValueOnce({
      ok: true,
      sync: lite(makeStats({ sync: { status: 'cancelled' } }).sync),
    })

    await store.cancelSync(1)
    expect(store.sync?.status).toBe('cancelled')
    expect(store.sync?.log).toEqual(['下载中 1/9', '下载中 2/9'])
    expect(store.syncBusy).toBe(false)
  })

  it('启动同步时日志从空开始（/sync 接口不带 log）', async () => {
    await load(makeStats({ sync: { status: 'done', log: ['上一轮的最后一行'] } }))
    mockStartSync.mockResolvedValueOnce({
      ok: true,
      sync: lite(makeStats({ sync: { status: 'running' } }).sync),
    })

    await store.startSync(1, 'inc')
    expect(store.sync?.status).toBe('running')
    expect(store.sync?.log).toEqual([])
    expect(store.pollInterval).toBe(ACTIVE_INTERVAL_MS)
  })
})

describe('请求合并与写回', () => {
  it('不 force 时共享同一个在飞请求，只发一次', async () => {
    const d = deferred<Stats>()
    mockFetchStats.mockReturnValueOnce(d.promise)
    const p1 = store.refresh()
    const p2 = store.refresh()
    expect(mockFetchStats).toHaveBeenCalledTimes(1)

    const stats = makeStats()
    d.resolve(stats)
    await expect(p1).resolves.toBe(stats)
    await expect(p2).resolves.toBe(stats)
  })

  it('期间有本地写回时，旧快照被丢弃并 300ms 后补拉', async () => {
    // 补拉靠的是「把下一次刷新提前」，前提是轮询本身在跑（App 已 start）
    store.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(store.sync?.status).toBe('idle')

    const d = deferred<Stats>()
    mockFetchStats.mockReturnValueOnce(d.promise)

    const p = store.refresh({ force: true })
    mockStartSync.mockResolvedValueOnce({
      ok: true,
      sync: lite(makeStats({ sync: { status: 'running' } }).sync),
    })
    await store.startSync(1, 'inc')
    expect(store.sync?.status).toBe('running')

    // 这份响应是「点启动之前」的状态，晚到也不能把 running 盖回去
    d.resolve(makeStats({ sync: { status: 'idle' } }))
    await expect(p).resolves.toBeNull()
    expect(store.sync?.status).toBe('running')

    const before = mockFetchStats.mock.calls.length
    await vi.advanceTimersByTimeAsync(300)
    expect(mockFetchStats.mock.calls.length).toBe(before + 1)
  })

  it('没有基准快照时写回不伪造：直接强拉一次', async () => {
    mockStartSync.mockResolvedValueOnce({
      ok: true,
      sync: lite(makeStats({ sync: { status: 'running' } }).sync),
    })
    await store.startSync(1, 'inc')

    // 还没有 snapshot，patch 只能触发一次 force 请求（假时间下 timer 0 才跑）
    await vi.advanceTimersByTimeAsync(0)
    expect(mockFetchStats).toHaveBeenCalled()
    expect(store.stats).toBeTruthy()
  })
})

describe('扫描基线与库切换', () => {
  const libA = { id: 1, name: 'A', account: null, authStatus: 'authed' as const, lastSyncAt: null }
  const libB = { id: 2, name: 'B', account: null, authStatus: 'authed' as const, lastSyncAt: null }

  it('冷启动首份终态快照 → 建一屏；同一库同一 runId 不重复重建照片墙', async () => {
    await load(makeStats({ library: libA }))
    const afterFirst = mockFetchAssets.mock.calls.length
    expect(afterFirst).toBeGreaterThan(0) // 冷启动首份终态快照 → 建一屏

    await load(makeStats({ library: libA }))
    expect(mockFetchAssets.mock.calls.length).toBe(afterFirst) // runId 没变，不重建
  })

  it('切库后扫描无变化：终态不再二次刷新照片墙', async () => {
    await load(makeStats({ library: libA }))
    const before = mockFetchAssets.mock.calls.length

    // 热切换库：新库先处于 scanning；无变化快速检查结束仍为 done，assetsChanged=false
    await load(makeStats({ library: libB, scan: { status: 'scanning', runId: 2, libraryId: 2 } }))
    await load(
      makeStats({
        library: libB,
        assets: 2,
        scan: { status: 'done', runId: 2, libraryId: 2, assetsChanged: false },
      }),
    )
    expect(mockFetchAssets.mock.calls.length).toBe(before)
  })

  it('切库后第一份快照就是无变化终态，也不当成冷启动再刷新', async () => {
    await load(makeStats({ library: libA }))
    const before = mockFetchAssets.mock.calls.length

    // runId 可能恰好相同（新库第一次扫描就是从 1 起），但前端已经通过切库流程重建过照片墙
    await load(
      makeStats({
        library: libB,
        scan: { status: 'done', runId: 1, libraryId: 2, assetsChanged: false },
      }),
    )
    expect(mockFetchAssets.mock.calls.length).toBe(before)
  })

  it('扫描确实改了资产（assetsChanged=true）→ 刷新照片墙；后续无变化扫描不再刷新', async () => {
    await load(makeStats({ library: libA }))
    const before = mockFetchAssets.mock.calls.length

    await load(makeStats({ scan: { status: 'scanning', runId: 2, libraryId: 1 } }))
    await load(
      makeStats({
        assets: 3,
        scan: { status: 'done', runId: 2, libraryId: 1, assetsChanged: true },
      }),
    )
    expect(mockFetchAssets.mock.calls.length).toBe(before + 1)

    const afterChanged = mockFetchAssets.mock.calls.length
    await load(makeStats({ scan: { status: 'scanning', runId: 3, libraryId: 1 } }))
    await load(
      makeStats({
        assets: 3,
        scan: { status: 'done', runId: 3, libraryId: 1, assetsChanged: false },
      }),
    )
    expect(mockFetchAssets.mock.calls.length).toBe(afterChanged)
  })

  it('扫描进行中已入库一批、照片墙还空着 → 先出一屏', async () => {
    await load(makeStats({ scan: { status: 'scanning', runId: 7 }, assets: 30 }))
    expect(mockFetchAssets).toHaveBeenCalled()
  })

  it('缩略图并发上限以后端交互预算为准（默认 2；浏览器同源上限 6 封顶）', async () => {
    expect(store.thumbConcurrency).toBe(2)
    await load(makeStats({ thumbConcurrency: 3 }))
    expect(store.thumbConcurrency).toBe(3)
    await load(
      makeStats({
        resources: {
          client: { thumbConcurrency: 10 },
        } as never,
      }),
    )
    expect(store.thumbConcurrency).toBe(6)
    await load(
      makeStats({
        resources: {
          client: { thumbConcurrency: 1 },
        } as never,
      }),
    )
    expect(store.thumbConcurrency).toBe(1)
  })
})

describe('前后台', () => {
  it('后台标签页启动不拉取，回到前台立刻补拉一次', async () => {
    store.stop()
    setActivePinia(createPinia())
    setHidden(true)
    store = useTaskStore()

    store.start()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(mockFetchStats).not.toHaveBeenCalled()

    setHidden(false)
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(0)
    expect(mockFetchStats).toHaveBeenCalledTimes(1)
  })
})
