/**
 * 顶栏「疑似重复」提示的取数逻辑（3.5-15 的可见性补丁）
 *
 * 守的是三件很容易做错的事：
 *   ① 只在**数据版本变化**时取一次，不能跟着 1.5 秒轮询一直取（那是全库自连接）；
 *      无变化扫描只涨 runId 不涨 dataVersion，也不能重复取；
 *   ② 扫描进行中取到的数是半截的，不许显示；
 *   ③ 换库后上一个库的提示必须立刻消失，否则点进去是别人的库。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { effectScope, nextTick, type EffectScope } from 'vue'
import type { Stats } from '../types'

vi.mock('../api/client', () => ({
  fetchStats: vi.fn(),
  fetchDuplicates: vi.fn(),
  fetchAssets: vi.fn(async () => ({ items: [], hasMore: false })),
  fetchDates: vi.fn(async () => ({ items: [] })),
  startSync: vi.fn(),
  cancelSync: vi.fn(),
  startLocalImport: vi.fn(),
  cancelImport: vi.fn(),
  setThumbLibrary: vi.fn(),
}))

import { fetchDuplicates, fetchStats } from '../api/client'
import { useTaskStore } from '../stores/tasks'
import { useSuspectedDuplicates } from './useSuspectedDuplicates'
import { makeStats } from '../test/fixtures'

const mockFetchStats = vi.mocked(fetchStats)
const mockFetchDuplicates = vi.mocked(fetchDuplicates)

/** 一次干净的候选响应：只有 1 条待确认 */
function dupReview(suspected: number, resolved = 0, ignored = 0) {
  return {
    items: [],
    resolved: [],
    ignored: [],
    suspectedCount: suspected,
    resolvedCount: resolved,
    ignoredCount: ignored,
  }
}

describe('useSuspectedDuplicates', () => {
  let scope: EffectScope
  let hint: ReturnType<typeof useSuspectedDuplicates>

  /** 让 store 吃下一份快照（走真实 refresh → applySnapshot 路径） */
  async function load(stats: Stats): Promise<void> {
    mockFetchStats.mockResolvedValueOnce(stats)
    await useTaskStore().refresh({ force: true })
    await nextTick()
  }

  beforeEach(() => {
    setActivePinia(createPinia())
    mockFetchStats.mockReset()
    mockFetchDuplicates.mockReset()
    mockFetchDuplicates.mockResolvedValue(dupReview(1))
    scope = effectScope()
    hint = scope.run(() => useSuspectedDuplicates())!
  })

  afterEach(() => {
    scope.stop()
    // refresh 成功后会自己排下一次轮询，不停掉会拖住进程
    useTaskStore().stop()
  })

  it('还没有快照时不请求，也不显示', () => {
    expect(mockFetchDuplicates).not.toHaveBeenCalled()
    expect(hint.visible.value).toBe(false)
  })

  it('扫描进行中不取数（半截的计数会让人以为在长）', async () => {
    await load(makeStats({ dataVersion: 7, scan: { status: 'scanning', runId: 7 } }))
    await nextTick()
    expect(mockFetchDuplicates).not.toHaveBeenCalled()
    expect(hint.visible.value).toBe(false)
  })

  it('扫描收尾后取一次并显示条数', async () => {
    await load(makeStats({ dataVersion: 7, scan: { status: 'done', runId: 7 } }))
    await nextTick()
    await nextTick()
    expect(mockFetchDuplicates).toHaveBeenCalledTimes(1)
    expect(hint.count.value).toBe(1)
    expect(hint.visible.value).toBe(true)
  })

  it('同一数据版本的后续轮询不再重复请求', async () => {
    await load(makeStats({ dataVersion: 7, scan: { status: 'done', runId: 7 } }))
    await nextTick()
    await load(makeStats({ dataVersion: 7, scan: { status: 'done', runId: 8 } }))
    await nextTick()
    expect(mockFetchDuplicates).toHaveBeenCalledTimes(1)
  })

  it('新的一轮扫描变化（dataVersion 变了）会重新取，哪怕上一轮已经处理完', async () => {
    await load(makeStats({ dataVersion: 7, scan: { status: 'done', runId: 7 } }))
    await nextTick()
    await load(makeStats({ dataVersion: 8, scan: { status: 'done', runId: 8 } }))
    await nextTick()
    expect(mockFetchDuplicates).toHaveBeenCalledTimes(2)
  })

  it('扫描无变化（runId 变了但 dataVersion 不变）不重复取', async () => {
    await load(makeStats({ dataVersion: 7, scan: { status: 'done', runId: 7 } }))
    await nextTick()
    await load(makeStats({ dataVersion: 7, scan: { status: 'done', runId: 8 } }))
    await nextTick()
    expect(mockFetchDuplicates).toHaveBeenCalledTimes(1)
  })

  it('没有候选时不显示（0 条不是提示，是噪音）', async () => {
    mockFetchDuplicates.mockResolvedValue(dupReview(0))
    await load(makeStats({ dataVersion: 7, scan: { status: 'done', runId: 7 } }))
    await nextTick()
    await nextTick()
    expect(hint.count.value).toBe(0)
    expect(hint.visible.value).toBe(false)
  })

  it('点「先不处理」压掉本数据版本，但版本变化发现新候选还会再出现', async () => {
    await load(makeStats({ dataVersion: 7, scan: { status: 'done', runId: 7 } }))
    await nextTick()
    await nextTick()
    hint.dismiss()
    expect(hint.visible.value).toBe(false)

    // 同一版本继续轮询：不许自己冒出来
    await load(makeStats({ dataVersion: 7, scan: { status: 'done', runId: 7 } }))
    await nextTick()
    expect(hint.visible.value).toBe(false)

    // 版本变化扫出新候选：重新提示
    await load(makeStats({ dataVersion: 8, scan: { status: 'done', runId: 8 } }))
    await nextTick()
    await nextTick()
    expect(hint.visible.value).toBe(true)
  })

  it('换库后上一个库的提示立刻消失，并按新库重新取', async () => {
    await load(
      makeStats({
        dataVersion: 7,
        scan: { status: 'done', runId: 7 },
        library: { id: 2, name: '工作库' } as never,
      }),
    )
    await nextTick()
    await nextTick()
    expect(hint.visible.value).toBe(true)

    // 新库还没有候选：计数清零，提示消失
    mockFetchDuplicates.mockResolvedValue(dupReview(0))
    await load(
      makeStats({
        dataVersion: 9,
        scan: { status: 'done', runId: 9 },
        library: { id: 3, name: '家庭库' } as never,
      }),
    )
    await nextTick()
    await nextTick()
    expect(hint.count.value).toBe(0)
    expect(hint.visible.value).toBe(false)
  })

  it('接口失败时静默：不显示、不抛错，等下一轮再说', async () => {
    mockFetchDuplicates.mockRejectedValueOnce(new Error('boom'))
    await load(makeStats({ dataVersion: 7, scan: { status: 'done', runId: 7 } }))
    await nextTick()
    await nextTick()
    expect(hint.visible.value).toBe(false)

    // 数据版本变化后还能正常提示（说明失败没把内部状态搞坏）
    await load(makeStats({ dataVersion: 8, scan: { status: 'done', runId: 8 } }))
    await nextTick()
    await nextTick()
    expect(hint.visible.value).toBe(true)
  })
})
