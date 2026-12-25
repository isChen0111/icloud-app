/**
 * 照片墙分页缓存（assets store）刷新策略单测（ADR-0014）
 *
 * 钉住「数据变更后合并更新，不清空整墙」：
 *   - init 幂等（切回照片墙不重复拉 /api/dates）；
 *   - refresh 只立即重拉可视页，其余已加载页保留并标为待对账，滚回来再原地合并；
 *   - 合并时字段未变的资产沿用旧对象引用，整页未变时连 pages.set 都不触发；
 *   - 不可见（搜索态/其他页面）期间 refresh 只标脏，不发任何请求；
 *   - 恢复可见后 resume 补一次刷新，仍只拉可视页。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import type { AssetDto, MonthGroup } from '../types'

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

function makeAsset(id: number, rev = 1000 + id): AssetDto {
  return {
    id,
    type: 'photo',
    filename: `IMG_${id}.jpg`,
    dateTaken: '2026-12-01T10:00:00+08:00',
    takenAtUtc: '2026-12-01T02:00:00.000Z',
    takenAtLocal: '2026-12-01T10:00:00+08:00',
    source: 'icloud',
    provenance: 'cloud',
    width: 100,
    height: 100,
    duration: null,
    orientation: null,
    gpsLat: null,
    gpsLon: null,
    rev,
  }
}

function makeAssets(count: number): AssetDto[] {
  return Array.from({ length: count }, (_, i) => makeAsset(i + 1))
}

function monthsOf(count: number): MonthGroup[] {
  return [{ ym: '2026-12', label: '2026年12月', count, offset: 0 }]
}

/** 可控的“后端倒序流”：fetchAssets 按 offset/limit 切片，且返回新对象模拟网络反序列化 */
let serverItems: AssetDto[] = []

function setServer(items: AssetDto[]): void {
  serverItems = items
  const count = items.length
  mockFetchDates.mockResolvedValue({ unit: 'month', items: monthsOf(count) })
  mockFetchAssets.mockImplementation(async (opts = {}) => {
    const offset = opts.offset ?? 0
    const limit = opts.limit ?? 120
    return {
      items: serverItems.slice(offset, offset + limit).map((a) => ({ ...a })),
      nextCursor: null,
      offset,
    }
  })
}

beforeEach(() => {
  setActivePinia(createPinia())
  mockFetchDates.mockReset()
  mockFetchAssets.mockReset()
  setServer(makeAssets(600))
})

describe('assets store 合并刷新', () => {
  it('init 幂等：已初始化后再次调用不重复请求 /api/dates 与首页', async () => {
    const store = useAssetStore()
    await store.init()
    await flush()
    expect(mockFetchDates).toHaveBeenCalledTimes(1)
    expect(mockFetchAssets).toHaveBeenCalledTimes(1)
    expect(mockFetchAssets.mock.calls[0]?.[0]).toMatchObject({ offset: 0 })
    expect(store.pages.get(0)?.map((a) => a.id)).toEqual(Array.from({ length: 120 }, (_, i) => i + 1))

    await store.init()
    await flush()
    expect(mockFetchDates).toHaveBeenCalledTimes(1)
    expect(mockFetchAssets).toHaveBeenCalledTimes(1)
  })

  it('refresh 只立即重拉可视页；其他已加载页保留并标为待对账，滚回来时原地合并', async () => {
    const store = useAssetStore()
    await store.init()
    store.setVisibleRange(120, 180)
    store.ensureRange(120, 180)
    store.ensureRange(240, 300)
    await flush()
    expect([...store.pages.keys()].sort((a, b) => a - b)).toEqual([0, 120, 240])

    const page0 = store.pages.get(0)!
    const oldPage120 = store.pages.get(120)!
    const oldPage240 = store.pages.get(240)!
    const old121 = oldPage120[0]!
    const old241 = oldPage240[0]!

    // 后端新增了一张最新照片（插在全局倒序流第 0 位）
    setServer([makeAsset(9999, 777), ...makeAssets(600)])
    mockFetchDates.mockClear()
    mockFetchAssets.mockClear()

    await store.refresh()
    await flush()

    // 只立即请求可视窗口覆盖的第 120 页；其他已加载页没有被清空
    expect(mockFetchDates).toHaveBeenCalledTimes(1)
    expect(mockFetchAssets.mock.calls.map((c) => c[0]?.offset)).toEqual([120])
    expect([...store.pages.keys()].sort((a, b) => a - b)).toEqual([0, 120, 240])
    expect(store.pages.get(0)).toBe(page0) // 非可视页仍保留旧内容与旧数组

    // 可视页原地合并：新流里偏移 120 是 id=120..239；旧页重叠部分沿用旧对象引用
    const merged120 = store.pages.get(120)!
    expect(merged120.map((a) => a.id)).toEqual(Array.from({ length: 120 }, (_, i) => i + 120))
    expect(merged120[1]).toBe(old121) // id=121 的旧对象引用复用

    // 已经对账过的可视页不再重复请求
    mockFetchAssets.mockClear()
    store.ensureRange(120, 180)
    await flush()
    expect(mockFetchAssets).not.toHaveBeenCalled()

    // 滚到待对账页：请求发出前后该页旧内容都还在，响应回来后原地合并
    store.ensureRange(240, 300)
    expect(store.getRange(240, 300)?.[0]?.id).toBe(241)
    expect(mockFetchAssets.mock.calls.map((c) => c[0]?.offset)).toEqual([240])
    await flush()
    const merged240 = store.pages.get(240)!
    expect(merged240.map((a) => a.id)).toEqual(Array.from({ length: 120 }, (_, i) => i + 240))
    expect(merged240[1]).toBe(old241) // id=241 的旧对象引用复用
  })

  it('整页内容未变时复用同一数组；单项字段变化只替换该项对象', async () => {
    const store = useAssetStore()
    await store.init()
    await flush()
    const page0 = store.pages.get(0)!
    const item1 = page0[0]!

    mockFetchAssets.mockClear()
    await store.refresh()
    await flush()
    expect(mockFetchAssets).toHaveBeenCalledTimes(1)
    expect(store.pages.get(0)).toBe(page0) // 连 pages.set 都没触发
    expect(store.pages.get(0)?.[0]).toBe(item1)

    // 只覆盖第 5 张（rev 变化），其余 119 张字段未变
    const changed = makeAssets(600).map((a) => (a.id === 5 ? makeAsset(5, 9999) : a))
    setServer(changed)
    mockFetchAssets.mockClear()
    await store.refresh()
    await flush()

    const nextPage0 = store.pages.get(0)!
    expect(nextPage0).not.toBe(page0)
    expect(nextPage0[4]?.rev).toBe(9999)
    expect(nextPage0[0]).toBe(item1) // 未变项继续复用旧对象
    expect(nextPage0[119]).toBe(page0[119])
  })

  it('总数缩小后裁掉超出新流范围的旧页', async () => {
    const store = useAssetStore()
    await store.init()
    store.setVisibleRange(120, 180)
    store.ensureRange(120, 180)
    store.ensureRange(240, 300)
    await flush()
    expect([...store.pages.keys()].sort((a, b) => a - b)).toEqual([0, 120, 240])

    store.setVisibleRange(240, 260)
    setServer(makeAssets(120))
    mockFetchAssets.mockClear()
    await store.refresh()
    await flush()

    expect([...store.pages.keys()]).toEqual([0])
    expect(mockFetchAssets.mock.calls.map((c) => c[0]?.offset)).toEqual([0])
  })

  it('refresh 拉取月份失败时保留全部旧页，不清空照片墙', async () => {
    const store = useAssetStore()
    await store.init()
    await flush()
    const page0 = store.pages.get(0)!
    mockFetchDates.mockRejectedValueOnce(new Error('network down'))

    await expect(store.refresh()).rejects.toThrow('network down')
    expect(store.pages.get(0)).toBe(page0)
    expect(store.getRange(0, 10)?.length).toBe(10)
  })

  it('隐藏期间 refresh 只标脏不发请求；恢复可见后 resume 只立即拉可视页', async () => {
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
    // 非可视页仍然保留在缓存里，没有被清空
    expect(store.pages.has(0)).toBe(true)
  })

  it('request 途中切为不可见：丢弃本次结果并标脏，恢复后重新拉', async () => {
    const store = useAssetStore()
    await store.init()
    await flush()
    mockFetchDates.mockClear()
    mockFetchAssets.mockClear()

    let release!: (v: { unit: string; items: MonthGroup[] }) => void
    mockFetchDates.mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve
      }) as never,
    )
    const pending = store.refresh()
    store.setActive(false)
    release({ unit: 'month', items: monthsOf(600) })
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
