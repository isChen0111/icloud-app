/**
 * 任务快照 → 照片墙刷新协调器
 *
 * 为什么独立出来：
 *   `tasks` store 只负责轮询与任务状态；`assets` store 只负责照片墙缓存。
 *   「服务端 dataVersion 变化后刷新照片墙」是两者之间的协作策略，不应该让
 *   `tasks.ts` 直接 import/call `assetStore`。这里订阅任务 store 的服务端快照，
 *   持有扫描完成/数据版本基线，再驱动 `assetStore.refresh()`。
 *
 * 刷新策略（ADR-0014）：
 *   - 扫描进行中已入库一批、照片墙还是空的 → 先出一屏，不必等扫描结束；
 *   - 冷启动首份快照就是终态 → 建一屏；切库后的首个快照不算冷启动（前端已重建过照片墙）；
 *   - 扫描进行中版本变了但照片墙非空 → 先不中途刷，等扫描结束后的快照再刷一次；
 *   - 非扫描状态下 dataVersion 变化（删除照片/标记重复/迁移改行）→ 合并刷新；
 *   - 缩略图进度变化不推进 dataVersion，因此不会触发整墙刷新；
 *   - 刷新失败时基线回退，让下一轮快照重试。
 *
 * 生命周期：由 `App.vue` 在根 setup 调用一次 `startTaskAssetSync()`，卸载时释放。
 */
import { useAssetStore } from './assets'
import { useTaskStore } from './tasks'
import type { Stats } from '../types'

/** 订阅任务快照并驱动照片墙刷新；返回停用函数（取消订阅） */
export function startTaskAssetSync(): () => void {
  const taskStore = useTaskStore()
  const assetStore = useAssetStore()

  /** 照片墙已同步到的数据版本：null = 当前库基线尚未建立（冷启动/刚切库）；-1 = 上次刷新失败待重试 */
  let baselineDataVersion: number | null = null
  let baselineStatus: Stats['scan']['status'] = 'idle'

  function detectScanCompletion(next: Stats, isFirstSnapshot: boolean): void {
    const { status } = next.scan
    const galleryEmpty = assetStore.totalCount === 0
    const versionChanged = baselineDataVersion !== null && next.dataVersion !== baselineDataVersion
    /** 本次扫描刚结束（上一轮还在 scanning） */
    const justFinished = (status === 'done' || status === 'error') && baselineStatus === 'scanning'
    /** 扫描进行中已入库一批、照片墙还是空的 → 先出一屏，不必等扫描结束 */
    const needFirstScreen = status === 'scanning' && next.assets > 0 && galleryEmpty
    /**
     * 冷启动首份快照就是终态（后端先跑完扫描，前端才打开）。
     * 必须限定「首次快照」：热切换库后的首个快照虽然基线也是 null，但前端已经
     * 通过 applyLibrarySwitch 重建过照片墙，不能把它当冷启动再刷一次。
     */
    const firstBaseline =
      isFirstSnapshot &&
      baselineDataVersion === null &&
      galleryEmpty &&
      (status === 'done' || status === 'error')

    const shouldRefresh =
      needFirstScreen ||
      firstBaseline ||
      (versionChanged && status !== 'scanning') ||
      (justFinished && status === 'error')
    const prevBaseline = baselineDataVersion
    // 扫描中版本变了但还没到刷新时机：保留旧基线，等扫描结束后的快照再触发一次
    const deferWhileScanning = status === 'scanning' && versionChanged && !needFirstScreen
    baselineStatus = status
    if (!deferWhileScanning) baselineDataVersion = next.dataVersion
    if (!shouldRefresh) return

    void assetStore.refresh().catch((err: unknown) => {
      console.error('[tasks] 数据变化后刷新照片墙失败:', err)
      // 基线回退，下一轮重试；-1 表示冷启动基线丢失，下次快照必然视为变化
      baselineDataVersion = prevBaseline ?? -1
      baselineStatus = 'scanning'
    })
  }

  return taskStore.onSnapshot((next, prev) => {
    // 后端热切换 / 删库后接管：库变了，数据版本基线作废，
    // 否则新库的第一个快照会被误判成「数据变了」而触发一次无谓的照片墙重建
    if (prev && prev.library?.id !== next.library?.id) baselineDataVersion = null
    detectScanCompletion(next, prev === null)
  })
}
