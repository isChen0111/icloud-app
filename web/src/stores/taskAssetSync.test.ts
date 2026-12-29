/**
 * 任务快照 → 照片墙刷新协调器单测（ADR-0014）
 *
 * 覆盖：
 *   - 冷启动 / 切库 / 扫描中 / 扫描结束的 dataVersion 刷新时机；
 *   - 缩略图进度变化不触发整墙刷新、不替换已加载页对象；
 *   - 刷新失败时基线回退、下一轮重试；
 *   - 任务 store 只广播服务端快照，本地 patch 不触发照片墙重建；
 *   - 架构守卫：stores/tasks.ts 不再直接依赖 assets store。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import type { AssetDto, Stats } from '../types'

vi.mock('../api/client', () => ({
  fetchStats: vi.fn(),
  fetchAssets: vi.fn(async () => ({ items: [], hasMore: false })),
  fetchDates: vi.fn(async () => ({ unit: 'month', items: [] })),
  startSync: vi.fn(),
  cancelSync: vi.fn(),
  startLocalImport: vi.fn(),
  cancelImport: vi.fn(),
  setThumbLibrary: vi.fn(),
}))

import { fetchAssets, fetchDates, fetchStats, startSync } from '../api/client'
import { useAssetStore } from './assets'
import { useTaskStore } from './tasks'
import { startTaskAssetSync } from './taskAssetSync'
import { makeStats } from '../test/fixtures'
import tasksSource from './tasks.ts?raw'

const mockFetchStats = vi.mocked(fetchStats)
const mockFetchAssets = vi.mocked(fetchAssets)
const mockFetchDates = vi.mocked(fetchDates)
const mockStartSync = vi.mocked(startSync)

const libA = { id: 1, name: 'A', account: null, authStatus: 'authed' as const, lastSyncAt: null }
const libB = { id: 2, name: 'B', account: null, authStatus: 'authed' as const, lastSyncAt: null }

let store: ReturnType<typeof useTaskStore>
let assetStore: ReturnType<typeof useAssetStore>
let stopSync: () => void

async function flush(): Promise<void> {
  for (let i = 0; i < 4; i += 1) await Promise.resolve()
}

beforeEach(() => {
  setActivePinia(createPinia())
  mockFetchStats.mockReset()
  mockFetchAssets.mockClear()
  mockFetchDates.mockReset()
  mockFetchDates.mockResolvedValue({ unit: 'month', items: [] })
  mockFetchStats.mockResolvedValue(makeStats())
  store = useTaskStore()
  assetStore = useAssetStore()
  stopSync = startTaskAssetSync()
})

afterEach(() => {
  stopSync()
  store.stop()
  vi.restoreAllMocks()
})

/** 拉一份快照落地（走真实 refresh → applySnapshot → 协调器路径） */
async function load(stats: Stats): Promise<void> {
  mockFetchStats.mockResolvedValueOnce(stats)
  await store.refresh({ force: true })
  await flush()
}

function makeAssetDto(id: number): AssetDto {
  return {
    id,
    type: 'photo',
    filename: `IMG_${id}.jpg`,
    dateTaken: '2026-12-01T10:00:00+08:00',
    source: 'icloud',
    provenance: 'cloud',
    width: 100,
    height: 100,
    duration: null,
    orientation: null,
    gpsLat: null,
    gpsLon: null,
    rev: 1000 + id,
  }
}

describe('数据版本 → 照片墙刷新时机', () => {
  it('冷启动首份终态快照 → 建一屏；同一库同一 dataVersion 不重复重建照片墙', async () => {
    await load(makeStats({ library: libA, dataVersion: 1 }))
    const afterFirst = mockFetchAssets.mock.calls.length
    expect(afterFirst).toBeGreaterThan(0) // 冷启动首份终态快照 → 建一屏

    await load(makeStats({ library: libA, dataVersion: 1 }))
    expect(mockFetchAssets.mock.calls.length).toBe(afterFirst) // 版本没变，不重建
  })

  it('切库后扫描无变化：终态不再二次刷新照片墙', async () => {
    await load(makeStats({ library: libA, dataVersion: 1 }))
    const before = mockFetchAssets.mock.calls.length

    // 热切换库：新库先处于 scanning；无变化快速检查结束仍为 done，dataVersion 不变
    await load(
      makeStats({ library: libB, dataVersion: 1, scan: { status: 'scanning', runId: 2, libraryId: 2 } }),
    )
    await load(
      makeStats({
        library: libB,
        assets: 2,
        dataVersion: 1,
        scan: { status: 'done', runId: 2, libraryId: 2, assetsChanged: false },
      }),
    )
    expect(mockFetchAssets.mock.calls.length).toBe(before)
  })

  it('切库后第一份快照就是终态，且新库 dataVersion 与旧库不同，也不当成冷启动再刷新', async () => {
    await load(makeStats({ library: libA, dataVersion: 1 }))
    const before = mockFetchAssets.mock.calls.length

    await load(
      makeStats({
        library: libB,
        dataVersion: 42,
        scan: { status: 'done', runId: 1, libraryId: 2, assetsChanged: false },
      }),
    )
    expect(mockFetchAssets.mock.calls.length).toBe(before)
  })

  it('扫描无变化但 runId 递增、dataVersion 不变 → 不刷新照片墙', async () => {
    await load(makeStats({ library: libA, dataVersion: 5 }))
    const before = mockFetchAssets.mock.calls.length

    await load(
      makeStats({ library: libA, dataVersion: 5, scan: { status: 'scanning', runId: 9, libraryId: 1 } }),
    )
    await load(
      makeStats({
        library: libA,
        dataVersion: 5,
        scan: { status: 'done', runId: 9, libraryId: 1, assetsChanged: false },
      }),
    )
    expect(mockFetchAssets.mock.calls.length).toBe(before)
  })

  it('扫描改了资产（dataVersion 递增）→ 结束刷新照片墙；后续无变化扫描不再刷新', async () => {
    await load(makeStats({ library: libA, dataVersion: 1 }))
    const before = mockFetchAssets.mock.calls.length

    await load(makeStats({ dataVersion: 1, scan: { status: 'scanning', runId: 2, libraryId: 1 } }))
    await load(
      makeStats({
        assets: 3,
        dataVersion: 2,
        scan: { status: 'done', runId: 2, libraryId: 1, assetsChanged: true },
      }),
    )
    expect(mockFetchAssets.mock.calls.length).toBe(before + 1)

    const afterChanged = mockFetchAssets.mock.calls.length
    await load(makeStats({ dataVersion: 2, scan: { status: 'scanning', runId: 3, libraryId: 1 } }))
    await load(
      makeStats({
        assets: 3,
        dataVersion: 2,
        scan: { status: 'done', runId: 3, libraryId: 1, assetsChanged: false },
      }),
    )
    expect(mockFetchAssets.mock.calls.length).toBe(afterChanged)
  })

  it('非扫描状态下 dataVersion 变化（删除照片/标记重复/迁移改行）也会刷新', async () => {
    await load(makeStats({ library: libA, dataVersion: 1 }))
    const before = mockFetchAssets.mock.calls.length

    await load(makeStats({ library: libA, dataVersion: 2, scan: { status: 'done', runId: 1, libraryId: 1 } }))
    expect(mockFetchAssets.mock.calls.length).toBe(before + 1)
  })

  it('缩略图完成只改单格，不推进版本、不刷新照片墙、不动已加载页', async () => {
    // 首个快照是 preparing：冷启动首屏刷新只发生这一次
    await load(
      makeStats({
        library: libA,
        dataVersion: 1,
        assets: 2,
        thumbnails: { status: 'preparing', total: 2, pending: 2, processed: 0, completed: 0 },
      }),
    )

    const page = [makeAssetDto(1), makeAssetDto(2)]
    assetStore.months = [{ ym: '2026-12', label: '2026年12月', count: 2, offset: 0 }]
    assetStore.pages.set(0, page)
    // reactive Map 读取时会包一层代理，先取一次作为后续“未被替换”的基准
    const cachedPage = assetStore.pages.get(0)
    const cachedFirst = cachedPage?.[0]
    const assetFetches = mockFetchAssets.mock.calls.length
    const dateFetches = mockFetchDates.mock.calls.length

    // 后台缩略图全部完成：thumbnails 从 preparing → done，但 dataVersion 不变
    await load(
      makeStats({
        library: libA,
        dataVersion: 1,
        assets: 2,
        thumbnails: { status: 'done', total: 2, pending: 0, processed: 2, completed: 2 },
      }),
    )
    expect(store.thumbsBusy).toBe(false)
    expect(mockFetchAssets.mock.calls.length).toBe(assetFetches)
    expect(mockFetchDates.mock.calls.length).toBe(dateFetches)
    expect(assetStore.pages.get(0)).toBe(cachedPage)
    expect(assetStore.pages.get(0)?.[0]).toBe(cachedFirst)
  })

  it('扫描进行中 dataVersion 变了且照片墙非空：不中途刷，扫描结束后补刷一次', async () => {
    await load(makeStats({ library: libA, dataVersion: 1, assets: 10 }))
    // 模拟照片墙已有一屏内容（默认 mock 返回空，totalCount 会是 0）
    assetStore.months = [{ ym: '2026-12', label: '2026年12月', count: 10, offset: 0 }]
    const before = mockFetchAssets.mock.calls.length

    await load(
      makeStats({
        library: libA,
        dataVersion: 2,
        assets: 11,
        scan: { status: 'scanning', runId: 2, libraryId: 1 },
      }),
    )
    expect(mockFetchAssets.mock.calls.length).toBe(before)

    await load(
      makeStats({
        library: libA,
        dataVersion: 2,
        assets: 11,
        scan: { status: 'done', runId: 2, libraryId: 1 },
      }),
    )
    expect(mockFetchAssets.mock.calls.length).toBe(before + 1)
  })

  it('扫描进行中已入库一批、照片墙还空着 → 先出一屏', async () => {
    await load(makeStats({ scan: { status: 'scanning', runId: 7 }, assets: 30 }))
    expect(mockFetchAssets).toHaveBeenCalled()
  })

  it('照片墙刷新失败时基线回退，下一轮快照会重试', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await load(makeStats({ library: libA, dataVersion: 1 }))
    const before = mockFetchDates.mock.calls.length

    mockFetchDates.mockRejectedValueOnce(new Error('dates failed'))
    await load(makeStats({ library: libA, dataVersion: 2 }))
    expect(mockFetchDates.mock.calls.length).toBe(before + 1)

    // 虽然版本还是 2，但上次失败把基线回退了 → 下一轮同版本快照仍会重试
    await load(makeStats({ library: libA, dataVersion: 2 }))
    expect(mockFetchDates.mock.calls.length).toBe(before + 2)
  })
})

describe('任务 store 快照订阅边界', () => {
  it('onSnapshot 只在服务端快照落地时触发，本地 patch 不触发；取消订阅后不再触发', async () => {
    const listener = vi.fn()
    const off = store.onSnapshot(listener)

    await load(makeStats({ library: libA, dataVersion: 1 }))
    expect(listener).toHaveBeenCalledTimes(1)
    const [next, prev] = listener.mock.calls[0] as [Stats, Stats | null]
    expect(next.library?.id).toBe(1)
    expect(prev).toBeNull()

    // 本地动作写回（patch）不是服务端轮询真相，不能触发照片墙刷新
    mockStartSync.mockResolvedValueOnce({
      ok: true,
      sync: { ...makeStats({ sync: { status: 'running' } }).sync, log: [] } as never,
    })
    await store.startSync(1, 'inc')
    await flush()
    expect(listener).toHaveBeenCalledTimes(1)

    off()
    await load(makeStats({ library: libA, dataVersion: 1 }))
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it('架构守卫：tasks store 不再直接 import 或调用 assets store', () => {
    expect(tasksSource).not.toMatch(/from\s+['"]\.\/assets['"]/)
    expect(tasksSource).not.toMatch(/\buseAssetStore\b/)
  })
})
