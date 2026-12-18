/**
 * 照片墙分页缓存（assets store）刷新策略单测
 *
 * 钉住「数据变更后只重拉可视页，其余页按需重拉」：
 *   - init 幂等（切回照片墙不重复拉 /api/dates）；
 *   - refresh 只重拉当前可视窗口覆盖的页，旧的其他页被清掉后滚动到再拉；
 *   - 不可见（搜索态/其他页面）期间 refresh 只标脏，不发任何请求；
 *   - 恢复可见后 resume 补一次刷新，仍只拉可视页。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

vi.mock('../api/client', () => ({
  fetchDates: vi.fn(),
  fetchAssets: vi.fn(),
}))

import { fetchAssets, fetchDates } from '../api/client'
import { useAssetStore } from './assets'

const mockFetchDates = vi.mocked(fetchDates)
const mockFetchAssets = vi.mocked(fetchAssets)

async function flush(): Promise<void> {
  for (let i = 0; i < 4; i++) await Promise.resolve()
}

const MONTHS_600 = [{ ym: '2026-12', label: '2026年12月', count: 600, offset: 0 }]

beforeEach(() => {
  setActivePinia(createPinia())
  mockFetchDates.mockReset()
  mockFetchAssets.mockReset()
  mockFetchDates.mockResolvedValue({ unit: 'month', items: MONTHS_600 })
  mockFetchAssets.mockResolvedValue({
    // 内容本身不参与断言（只关心请求哪些页），给空数组也能让 pages.has(p) 成立
    items: [] as never,
    nextCursor: null,
    offset: 0,
  })
})

describe('assets store 增量刷新', () => {
  it('init 幂等：已初始化后再次调用不重复请求 /api/dates 与首页', async () => {
    const store = useAssetStore()
    await store.init()
    await flush()
    expect(mockFetchDates).toHaveBeenCalledTimes(1)
    expect(mockFetchAssets).toHaveBeenCalledTimes(1)
    expect(mockFetchAssets.mock.calls[0]?.[0]).toMatchObject({ offset: 0 })

    await store.init()
    await flush()
    expect(mockFetchDates).toHaveBeenCalledTimes(1)
    expect(mockFetchAssets).toHaveBeenCalledTimes(1)
  })

  it('refresh 只重拉可视窗口覆盖的页，其余已加载页清掉后滚动到时再拉', async () => {
    const store = useAssetStore()
    await store.init()
    store.setVisibleRange(120, 180)
    store.ensureRange(120, 180)
    store.ensureRange(240, 300)
    await flush()
    expect([...store.pages.keys()].sort((a, b) => a - b)).toEqual([0, 120, 240])

    mockFetchDates.mockClear()
    mockFetchAssets.mockClear()
    await store.refresh()
    await flush()

    expect(mockFetchDates).toHaveBeenCalledTimes(1)
    expect(mockFetchAssets.mock.calls.map((c) => c[0]?.offset)).toEqual([120])
    expect(store.pages.has(120)).toBe(true)
    expect(store.pages.has(0)).toBe(false)
    expect(store.pages.has(240)).toBe(false)

    // 其余页不是丢弃：滚动到可视区时 ensureRange 按需重拉
    store.ensureRange(240, 300)
    await flush()
    expect(mockFetchAssets.mock.calls.map((c) => c[0]?.offset)).toEqual([120, 240])
  })

  it('隐藏期间 refresh 只标脏不发请求；恢复可见后 resume 只拉可视页', async () => {
    const store = useAssetStore()
    await store.init()
    store.setVisibleRange(120, 180)
    store.ensureRange(120, 180)
    await flush()
    mockFetchDates.mockClear()
    mockFetchAssets.mockClear()

    store.setActive(false)
    await store.refresh()
    await flush()
    expect(mockFetchDates).not.toHaveBeenCalled()
    expect(mockFetchAssets).not.toHaveBeenCalled()

    store.setActive(true)
    await store.resume()
    await flush()
    expect(mockFetchDates).toHaveBeenCalledTimes(1)
    expect(mockFetchAssets.mock.calls.map((c) => c[0]?.offset)).toEqual([120])
  })

  it('request 途中切为不可见：丢弃本次结果并标脏，恢复后重新拉', async () => {
    const store = useAssetStore()
    await store.init()
    await flush()
    mockFetchDates.mockClear()
    mockFetchAssets.mockClear()

    let release!: (v: { unit: string; items: typeof MONTHS_600 }) => void
    mockFetchDates.mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve
      }) as never,
    )
    const pending = store.refresh()
    store.setActive(false)
    release({ unit: 'month', items: MONTHS_600 })
    await pending
    await flush()
    expect(mockFetchAssets).not.toHaveBeenCalled()

    store.setActive(true)
    await store.resume()
    await flush()
    expect(mockFetchDates).toHaveBeenCalledTimes(2)
    expect(mockFetchAssets.mock.calls.map((c) => c[0]?.offset)).toEqual([0])
  })
})
