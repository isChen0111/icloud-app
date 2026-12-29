/**
 * 顶栏状态派生的单测（阶段 5-1 首批）
 *
 * 这些用例守的是**已经踩过的坑**，不是"覆盖率好看"。三条最要紧：
 *   ① 搬运中（同步/导入在跑）但完整扫描没跑 → 扫描行必须说「完成后全量对账」，
 *      不能显示上一轮残留的「扫描完成」，也不能说新文件还没入库；
 *   ② 预览图行**不能**跟着扫描行走 —— 同步期间「上一轮扫完、缩略图队列在跑」是常态，
 *      绑在一起就会出现「正在生成 40%」上面写着「等待扫描完成」；
 *   ③ 顶栏摘要的优先级：扫描 > 搬运 > 其它长任务 > 预览图 > 已同步。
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
import { makeStats } from '../test/fixtures'

const mockFetchStats = vi.mocked(fetchStats)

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
      await load(makeStats({ scan: { status: 'scanning', scannedFiles: 1234, totalFiles: 2000 } }))
      expect(bar.statusSummary.value).toBe('正在扫描 · 我的相册 · 已检查 1,234 / 2,000 个文件')
    })

    it('扫描收集阶段还没有总数时显示遍历文案，不显示「已检查 0 个文件」', async () => {
      await load(makeStats({ scan: { status: 'scanning', scannedFiles: 0, totalFiles: 0 } }))
      expect(bar.statusSummary.value).toBe('正在扫描 · 我的相册 · 正在遍历目录…')
    })

    it('同步下载中（还没开始收尾扫描）说「正在下载新照片」，不能说「已同步」', async () => {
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

    it('同步中断且已链接 → 顶栏提示可继续拉取，且不被预览图进度盖住', async () => {
      await load(
        makeStats({
          library: { id: 1, name: '我的相册', account: 'a@b.c', authStatus: 'authed', lastSyncAt: null },
          sync: {
            status: 'error',
            errorKind: 'network',
            message: '下载中断：网络异常，请稍后点击「继续拉取」补齐缺失文件',
          },
          thumbnails: { status: 'preparing', total: 100, processed: 40 },
        }),
      )
      expect(bar.statusSummary.value).toBe('同步中断 · 可继续拉取')
      expect(bar.statusTone.value).toBe('error')
      expect(bar.headingTitle.value).toBe('同步中断')
    })

    it('同步中断且会话过期 → 顶栏提示重新链接，不引导继续拉取', async () => {
      await load(
        makeStats({
          library: { id: 1, name: '我的相册', account: 'a@b.c', authStatus: 'expired', lastSyncAt: null },
          sync: {
            status: 'error',
            errorKind: 'auth',
            message: 'iCloud 会话已过期，请重新链接后再点击「继续拉取」',
          },
        }),
      )
      expect(bar.statusSummary.value).toBe('同步中断 · 请重新链接 iCloud')
      expect(bar.statusTone.value).toBe('error')
    })

    it('扫描完成但预览图还在生成 → 报百分比（不是「已同步」）', async () => {
      await load(makeStats({ thumbnails: { status: 'preparing', total: 100, processed: 40 } }))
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

    it('同步失败 → error（优先于预览图准备/失败提示）', async () => {
      await load(
        makeStats({
          sync: { status: 'error', errorKind: 'unknown' },
          thumbnails: { status: 'preparing', total: 10, processed: 2 },
        }),
      )
      expect(bar.statusTone.value).toBe('error')
    })

    it('空闲未开始 → idle', async () => {
      await load(makeStats({ scan: { status: 'idle' } }))
      expect(bar.statusTone.value).toBe('idle')
    })
  })

  describe('scanPhase：搬运等待态', () => {
    it('同步在下载、收尾扫描还没开始 → waiting（不是 done），且说明会边落位边增量登记', async () => {
      await load(makeStats({ scan: { status: 'done', totalFiles: 650 }, sync: { status: 'running' } }))
      expect(bar.scanPhase.value).toBe('waiting')
      expect(bar.scanTitle.value).toBe('下载中 · 完成后全量对账')
      expect(bar.scanHint.value).toBe('新文件落稳后会增量登记入库，下载结束后再做全量对账扫描')
    })

    it('导入落位阶段的提示词与同步不同：说清登记在归置期间持续发生', async () => {
      await load(makeStats({ scan: { status: 'done' }, import: { status: 'running', phase: 'copying' } }))
      expect(bar.scanTitle.value).toBe('归置中 · 完成后全量对账')
      expect(bar.scanHint.value).toBe('照片按组落位后增量登记入库，归置结束后再做全量对账扫描')
    })

    it('扫描出错优先于「搬运中」：异常不该被等待态盖掉', async () => {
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

    it('扫描进行中 → 预览图行沿用扫描态，不再声称要等扫描结束才入后台队列', async () => {
      await load(makeStats({ scan: { status: 'scanning' } }))
      expect(bar.thumbPhase.value).toBe('scanning')
      expect(bar.thumbHint.value).toContain('入库后会自动加入后台队列')
      expect(bar.thumbHint.value).not.toContain('扫描结束后')
    })

    it('库里没有待生成项且不在搬运 → 「暂无预览图任务」', async () => {
      await load(makeStats())
      expect(bar.thumbPhase.value).toBe('empty')
      expect(bar.thumbTitle.value).toBe('暂无预览图任务')
    })

    it('库里没有待生成项但正在搬运 → 「等待新照片入库」（说「已就绪」像在敷衍）', async () => {
      await load(makeStats({ sync: { status: 'running' } }))
      expect(bar.thumbTitle.value).toBe('等待新照片入库')
      expect(bar.thumbHint.value).toBe('新照片入库后会自动准备预览图')
    })
  })

  describe('导入比例与可取消性', () => {
    it('总数未知（还在遍历源目录）时百分比是 null，不是 0', async () => {
      await load(makeStats({ import: { status: 'running', phase: 'copying', totalFiles: 0 } }))
      expect(bar.importPercent.value).toBeNull()
      expect(bar.importPhaseText.value).toBe('正在准备导入')
    })

    it('收尾全量对账（scanning）阶段不可取消，已请求取消时也锁住', async () => {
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

    it('搬运期间（watcherCollecting）不再显示旧的「暂停监听/定时刷新预览」文案', async () => {
      await load(
        makeStats({
          import: {
            status: 'running',
            phase: 'copying',
            totalFiles: 10,
            processedFiles: 2,
            watcherCollecting: true,
          },
        }),
      )
      expect(bar.importCountText.value).toBe('2 / 10')

      await load(
        makeStats({
          sync: {
            status: 'running',
            phase: 'downloading',
            watcherCollecting: true,
            message: '已下载 12 项',
          },
        }),
      )
      expect(bar.syncDisplayText.value).toBe('已下载 12 项')

      await load(
        makeStats({
          sync: {
            status: 'running',
            phase: 'finalizing',
            watcherCollecting: true,
            message: '正在整理已下载的照片…',
          },
        }),
      )
      expect(bar.syncDisplayText.value).toBe('正在整理已下载的照片…')
    })
  })

  describe('同步按钮锁定与出口', () => {
    it('纯本地库（未绑 iCloud）不出现「去登录」出口', async () => {
      await load(
        makeStats({
          library: { id: 1, name: '本地库', account: null, authStatus: 'none', lastSyncAt: null },
        }),
      )
      expect(bar.libAuth.value).toBe('local')
      expect(bar.syncLocked.value).toBe(true)
      expect(bar.authNeedsLink.value).toBe(false)
    })

    it('会话过期 → 锁定并给「重新登录」出口', async () => {
      await load(
        makeStats({
          library: { id: 1, name: '我的相册', account: 'a@b.c', authStatus: 'expired', lastSyncAt: null },
        }),
      )
      expect(bar.syncLocked.value).toBe(true)
      expect(bar.authNeedsLink.value).toBe(true)
      expect(bar.authActionText.value).toBeTruthy()
    })
  })

  describe('同步中断恢复：倒计时与继续拉取', () => {
    const authedLib = {
      id: 1,
      name: '我的相册',
      account: 'a@b.c',
      authStatus: 'authed' as const,
      lastSyncAt: null,
    }

    it('等待自动重试倒计时以 retryAt 为准（30 秒间隔可驱动）', async () => {
      const retryAt = new Date(Date.now() + 30_000).toISOString()
      await load(
        makeStats({
          sync: {
            status: 'waiting_retry',
            phase: 'downloading',
            message: '下载中断：网络异常，将自动重试（第 1/2 次）… 已下载 8 项',
            downloaded: 8,
            retryAttempt: 1,
            retryMax: 2,
            retryAt,
          },
        }),
      )
      const match = bar.syncDisplayText.value.match(/· (\d+) 秒后继续$/)
      expect(match).not.toBeNull()
      expect(Number(match![1])).toBeGreaterThanOrEqual(28)
      expect(Number(match![1])).toBeLessThanOrEqual(30)

      // 进入第二次重试：retryAt / 次数变化后倒计时必须重新按新时间计算
      await load(
        makeStats({
          sync: {
            status: 'waiting_retry',
            phase: 'downloading',
            message: '下载中断：网络异常，将自动重试（第 2/2 次）… 已下载 8 项',
            downloaded: 8,
            retryAttempt: 2,
            retryMax: 2,
            retryAt: new Date(Date.now() + 30_000).toISOString(),
          },
        }),
      )
      const match2 = bar.syncDisplayText.value.match(/· (\d+) 秒后继续$/)
      expect(match2).not.toBeNull()
      expect(Number(match2![1])).toBeGreaterThanOrEqual(28)
      expect(Number(match2![1])).toBeLessThanOrEqual(30)
    })

    it('错误终态在已链接库上可恢复；文案由后端给出且包含「继续拉取」', async () => {
      await load(
        makeStats({
          library: authedLib,
          sync: {
            status: 'error',
            errorKind: 'network',
            message:
              '下载中断：网络异常（已自动重试 2 次）。已下载 42 项并已保存，请稍后点击「继续拉取」补齐缺失文件',
            downloaded: 42,
          },
        }),
      )
      expect(bar.syncResumable.value).toBe(true)
      expect(bar.syncDisplayText.value).toContain('继续拉取')
      expect(bar.syncLocked.value).toBe(false)
    })

    it('会话过期时保持锁定，不显示「继续拉取」恢复按钮', async () => {
      await load(
        makeStats({
          library: { ...authedLib, authStatus: 'expired' as const },
          sync: {
            status: 'error',
            errorKind: 'auth',
            message: 'iCloud 会话已过期，请重新链接后再点击「继续拉取」',
          },
        }),
      )
      expect(bar.syncLocked.value).toBe(true)
      expect(bar.syncResumable.value).toBe(false)
      expect(bar.authNeedsLink.value).toBe(true)
    })
  })

  describe('长任务', () => {
    it('空闲时 runningTask 必须是 null（「全部停止」靠它决定显不显示）', async () => {
      await load(makeStats())
      expect(bar.runningTask.value).toBeNull()
    })

    it('有任务时带出库名，供顶栏显示「正在… · 库名」', async () => {
      await load(makeStats({ task: { kind: 'sync', libraryId: 3, libraryName: '老家', message: '' } }))
      expect(bar.runningTask.value?.libraryName).toBe('老家')
    })
  })

  describe('名下没有库', () => {
    /**
     * 后端在「没有库」时回零值快照 + `library: null`（S3 收尾的读闸）。
     * 顶栏若照旧走「扫描 idle」分支会显示「等待照片库检查」——读起来像
     * 「库在、只是还没扫」，而实际是一个库都没有。这条守的是「说真话」。
     */
    it('stats.library 为 null → 顶栏说「还没有照片库」，不说「等待照片库检查」', async () => {
      const empty = { ...makeStats(), library: null }
      await load(empty)
      expect(bar.statusSummary.value).toBe('还没有照片库')
    })
  })
})
