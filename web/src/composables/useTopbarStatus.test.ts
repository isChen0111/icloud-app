/**
 * 顶栏状态派生的单测（阶段 5-1 首批）
 *
 * 这些用例守的是**已经踩过的坑**，不是"覆盖率好看"。三条最要紧：
 *   ① 落库中（搬运文件）但扫描没跑 → 扫描行必须说「等待落库完成后扫描」，
 *      不能显示上一轮残留的「扫描完成」；
 *   ② 预览图行**不能**跟着扫描行走 —— 同步期间「上一轮扫完、批次在跑」是常态，
 *      绑在一起就会出现「正在生成 40%」上面写着「等待扫描完成」；
 *   ③ 顶栏摘要的优先级：扫描 > 落库 > 其它长任务 > 预览图 > 已同步。
 *      顺序错了会出现「正在迁移 30 个视频」被「照片库已同步」盖住。
 *
 * 测法：mock 掉 `api/client` 的 `fetchStats`，用真实 store 的 `refresh()` 落地快照。
 * 不直接改 store 内部 state —— `snapshot` 是闭包私有的，能改的地方就不该是测试。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { effectScope, nextTick, type EffectScope } from 'vue'
import type { Stats } from '../types'

vi.mock('../api/client', () => ({
  fetchStats: vi.fn(),
  // store 的 applySnapshot 会顺手让照片墙刷新。形状要对：`fetchDates` 回的是
  // `{ items: MonthGroup[] }`，写成 `{ months: [] }` 会在 reduce 处抛错，
  // 用例照样能过但会刷一屏 stderr，掩盖真正的问题
  fetchAssets: vi.fn(async () => ({ items: [], hasMore: false })),
  fetchDates: vi.fn(async () => ({ items: [] })),
  startSync: vi.fn(),
  cancelSync: vi.fn(),
  startLocalImport: vi.fn(),
  cancelImport: vi.fn(),
  setThumbLibrary: vi.fn(),
}))

import { fetchStats } from '../api/client'
import { useTaskStore } from '../stores/tasks'
import { useTopbarStatus } from './useTopbarStatus'

const mockFetchStats = vi.mocked(fetchStats)

/** 造一份「一切正常、刚扫完、没有任务」的快照，用例只覆盖自己关心的字段 */
function makeStats(patch: {
  scan?: Partial<Stats['scan']>
  thumbnails?: Partial<Stats['thumbnails']>
  sync?: Partial<Stats['sync']>
  import?: Partial<Stats['import']>
  task?: Stats['task']
  library?: Stats['library']
} = {}): Stats {
  return {
    assets: 0,
    photos: 0,
    videos: 0,
    livePhotos: 0,
    totalBytes: null,
    totalSizeGB: null,
    thumbQueue: 0,
    thumbConcurrency: 4,
    thumbQueueMetrics: { running: 0, interactiveRunning: 0, interactiveWaiting: 0, cancelled: 0 },
    thumbnails: {
      status: 'done',
      total: 0,
      processed: 0,
      completed: 0,
      pending: 0,
      failed: 0,
      ...patch.thumbnails,
    },
    ignoredThumbnails: 0,
    scan: {
      status: 'done',
      runId: 1,
      source: 'idle',
      totalFiles: 0,
      scannedFiles: 0,
      assetsFound: 0,
      assetsAdded: 0,
      message: '',
      ...patch.scan,
    },
    library: patch.library ?? {
      id: 1,
      name: '我的相册',
      account: null,
      authStatus: 'authed',
      lastSyncAt: null,
    },
    sync: {
      status: 'idle',
      libraryId: 1,
      kind: 'full',
      message: '',
      downloaded: 0,
      startedAt: null,
      finishedAt: null,
      log: [],
      ...patch.sync,
    },
    import: {
      status: 'idle',
      phase: 'idle',
      libraryId: 1,
      source: 'local',
      mode: 'copy',
      message: '',
      totalFiles: 0,
      processedFiles: 0,
      skipped: 0,
      exifPatched: 0,
      exifFailed: 0,
      exifSkipped: 0,
      exifMtimeFailed: 0,
      failedCount: 0,
      failures: [],
      cancelRequested: false,
      startedAt: null,
      finishedAt: null,
      ...patch.import,
    },
    task: patch.task ?? null,
  }
}

describe('useTopbarStatus', () => {
  let scope: EffectScope
  let bar: ReturnType<typeof useTopbarStatus>

  /** 让 store 吃下一份快照（走真实的 refresh → applySnapshot 路径） */
  async function load(stats: Stats): Promise<void> {
    mockFetchStats.mockResolvedValueOnce(stats)
    await useTaskStore().refresh({ force: true })
    await nextTick()
  }

  beforeEach(() => {
    setActivePinia(createPinia())
    mockFetchStats.mockReset()
    // composable 内部注册了 watch（同步重试倒计时），必须有个作用域收着，
    // 否则 vitest 会提示 "watch outside of component instance" 且用例之间互相污染
    scope = effectScope()
    bar = scope.run(() => useTopbarStatus())!
  })

  afterEach(() => {
    scope.stop()
    // refresh 成功后会自己 schedule 下一次轮询，不停掉会拖住进程
    useTaskStore().stop()
  })

  describe('statusSummary：优先级', () => {
    it('没有快照且离线时说「正在连接」，不是「状态暂不可用」', async () => {
      expect(bar.statusSummary.value).toBe('正在连接照片库…')
    })

    it('扫描中优先于一切，并带上库名（多库下要知道等哪一边）', async () => {
      await load(makeStats({ scan: { status: 'scanning', scannedFiles: 1234 } }))
      expect(bar.statusSummary.value).toBe('正在扫描 · 我的相册 · 已检查 1,234 个文件')
    })

    it('落库中（同步在跑、还没开始扫描）说「正在下载新照片」，不能说「已同步」', async () => {
      await load(
        makeStats({
          // 上一轮扫描留下的 done + 旧计数，正是这里的陷阱
          scan: { status: 'done', totalFiles: 650 },
          sync: { status: 'running' },
        }),
      )
      expect(bar.statusSummary.value).toBe('正在下载新照片 · 我的相册')
    })

    it('导入在跑时带百分比', async () => {
      await load(
        makeStats({
          import: { status: 'running', phase: 'copying', totalFiles: 200, processedFiles: 50 },
        }),
      )
      expect(bar.statusSummary.value).toBe('正在导入新照片 · 25% · 我的相册')
    })

    it('对齐检查这类不扫描也不搬运的任务，也要盖住「已同步」', async () => {
      await load(
        makeStats({
          task: { kind: 'clouddiff', libraryId: 1, libraryName: '我的相册', message: '' },
        }),
      )
      expect(bar.statusSummary.value).toBe('云端对齐检查 · 我的相册')
    })

    it('视频迁移要说「视频迁移」，不能落到「照片库已同步」', async () => {
      await load(
        makeStats({
          task: { kind: 'migrate', libraryId: 1, libraryName: '我的相册', message: '' },
        }),
      )
      expect(bar.statusSummary.value).toBe('视频迁移 · 我的相册')
    })

    it('扫描完成但预览图还在生成 → 报百分比（不是「已同步」）', async () => {
      await load(
        makeStats({ thumbnails: { status: 'preparing', total: 100, processed: 40 } }),
      )
      expect(bar.statusSummary.value).toBe('正在生成预览图 · 40%')
    })

    it('预览图有失败项 → 明确报「失败 N 项」', async () => {
      await load(makeStats({ thumbnails: { status: 'done', total: 10, failed: 3 } }))
      expect(bar.statusSummary.value).toBe('预览图失败 · 3 项')
    })

    it('全都干净才是「照片库已同步」', async () => {
      await load(makeStats())
      expect(bar.statusSummary.value).toBe('照片库已同步')
    })
  })

  describe('statusTone：圆点颜色', () => {
    it('扫描失败 → error', async () => {
      await load(makeStats({ scan: { status: 'error' } }))
      expect(bar.statusTone.value).toBe('error')
    })

    it('同步在跑 → active（文件在往库里拷，不能是静止的勾）', async () => {
      await load(makeStats({ sync: { status: 'running' } }))
      expect(bar.statusTone.value).toBe('active')
    })

    it('全部完成但有预览图失败 → warning', async () => {
      await load(makeStats({ thumbnails: { status: 'done', failed: 2 } }))
      expect(bar.statusTone.value).toBe('warning')
    })

    it('空闲未开始 → idle', async () => {
      await load(makeStats({ scan: { status: 'idle' } }))
      expect(bar.statusTone.value).toBe('idle')
    })
  })

  describe('scanPhase：落库等待态', () => {
    it('同步在搬文件、扫描还没开始 → waiting（不是 done）', async () => {
      await load(makeStats({ scan: { status: 'done', totalFiles: 650 }, sync: { status: 'running' } }))
      expect(bar.scanPhase.value).toBe('waiting')
      expect(bar.scanTitle.value).toBe('等待落库完成后扫描')
    })

    it('导入落库阶段的提示词与同步不同：说清是谁完成后扫描', async () => {
      await load(
        makeStats({ scan: { status: 'done' }, import: { status: 'running', phase: 'copying' } }),
      )
      expect(bar.scanHint.value).toBe('导入的照片归置完成后会自动扫描')
    })

    it('扫描出错优先于「正在落库」：异常不该被等待态盖掉', async () => {
      await load(makeStats({ scan: { status: 'error' }, sync: { status: 'running' } }))
      expect(bar.scanPhase.value).toBe('error')
    })
  })

  describe('thumbPhase：与扫描行解耦', () => {
    it('同步在跑、上一轮已扫完、批次正在生成 → 扫描行 waiting，预览图行仍是 preparing', async () => {
      await load(
        makeStats({
          scan: { status: 'done' },
          sync: { status: 'running' },
          thumbnails: { status: 'preparing', total: 10, processed: 4 },
        }),
      )
      // 这一对断言就是"绑在一起"那个 bug 的反向探针
      expect(bar.scanPhase.value).toBe('waiting')
      expect(bar.thumbPhase.value).toBe('preparing')
      expect(bar.thumbTitle.value).toBe('正在生成预览图')
      expect(bar.thumbnailPercent.value).toBe(40)
    })

    it('扫描进行中 → 预览图行说「扫描后统计」，不给假百分比', async () => {
      await load(makeStats({ scan: { status: 'scanning' } }))
      expect(bar.thumbPhase.value).toBe('scanning')
      expect(bar.thumbHint.value).toContain('扫描结束后进入后台队列')
    })

    it('库里没有待生成项且不在落库 → 「暂无预览图任务」', async () => {
      await load(makeStats())
      expect(bar.thumbPhase.value).toBe('empty')
      expect(bar.thumbTitle.value).toBe('暂无预览图任务')
    })

    it('库里没有待生成项但正在落库 → 「等待新照片入库」（说「已就绪」像在敷衍）', async () => {
      await load(makeStats({ sync: { status: 'running' } }))
      expect(bar.thumbTitle.value).toBe('等待新照片入库')
    })
  })

  describe('导入比例与可取消性', () => {
    it('总数未知（还在遍历源目录）时百分比是 null，不是 0', async () => {
      await load(makeStats({ import: { status: 'running', phase: 'copying', totalFiles: 0 } }))
      expect(bar.importPercent.value).toBeNull()
      expect(bar.importPhaseText.value).toBe('正在准备导入')
    })

    it('落库（scanning）阶段不可取消，已请求取消时也锁住', async () => {
      await load(
        makeStats({ import: { status: 'running', phase: 'scanning', totalFiles: 10, processedFiles: 10 } }),
      )
      expect(bar.importCanCancel.value).toBe(false)
      expect(bar.importPhaseText.value).toBe('照片已归置完成')
    })

    it('归置阶段可取消', async () => {
      await load(
        makeStats({ import: { status: 'running', phase: 'copying', totalFiles: 10, processedFiles: 2 } }),
      )
      expect(bar.importCanCancel.value).toBe(true)
    })
  })

  describe('同步按钮锁定与出口', () => {
    it('纯本地库（未绑 iCloud）不出现「去登录」出口', async () => {
      await load(makeStats({ library: { id: 1, name: '本地库', account: null, authStatus: 'none', lastSyncAt: null } }))
      expect(bar.libAuth.value).toBe('local')
      expect(bar.syncLocked.value).toBe(true)
      expect(bar.authNeedsLink.value).toBe(false)
    })

    it('会话过期 → 锁定并给「重新登录」出口', async () => {
      await load(
        makeStats({ library: { id: 1, name: '我的相册', account: 'a@b.c', authStatus: 'expired', lastSyncAt: null } }),
      )
      expect(bar.syncLocked.value).toBe(true)
      expect(bar.authNeedsLink.value).toBe(true)
      expect(bar.authActionText.value).toBeTruthy()
    })
  })

  describe('长任务', () => {
    it('空闲时 runningTask 必须是 null（「全部停止」靠它决定显不显示）', async () => {
      await load(makeStats())
      expect(bar.runningTask.value).toBeNull()
    })

    it('有任务时带出库名，供顶栏显示「正在… · 库名」', async () => {
      await load(
        makeStats({ task: { kind: 'sync', libraryId: 3, libraryName: '老家', message: '' } }),
      )
      expect(bar.runningTask.value?.libraryName).toBe('老家')
    })
  })
})
