/**
 * 当前库「疑似重复」计数共享状态（顶栏提示 + 设置页库卡片共用）
 *
 * 为什么合并成一份 store：
 *   - 两处以前各自持有一份 ref，各自拉 `/api/duplicates` 全量列表（三段数组），
 *     打开设置页等于把同一份全库自连接结果再取一遍并重新算一次；
 *   - 现在只拉轻量 `/api/duplicates/counts`，且全局只有一个 watcher：
 *     首次拿到快照 / dataVersion 变化（且扫描不在进行中）时取一次，两处读同一份数字；
 *   - 切库立刻清空旧库计数并作废在途响应，避免把 A 库的候选数短暂挂到 B 库卡片上；
 *   - 弹窗写操作后的计数通过 applyCounts 立刻同步到两处；pending 的 dataVersion 变化
 *     随后触发一次轻量 counts 请求确认（后端命中重复评审缓存，几乎零成本）。
 */
import { computed, ref, watch } from 'vue'
import { defineStore } from 'pinia'
import { fetchDuplicateCounts } from '../api/client'
import { selectedLibraryId } from './librarySelection'
import { useTaskStore } from './tasks'
import type { DuplicateCountSummary } from '../types'

export const useDuplicatesStore = defineStore('duplicates', () => {
  const tasks = useTaskStore()

  /** 待确认（会触发顶栏提示的条数） */
  const suspectedCount = ref(0)
  /** 已处理 = 已确认 + 已忽略（设置页卡片展示，撤销入口不消失） */
  const handledCount = ref(0)
  /** 这批计数对应的 dataVersion；「先不处理」只压掉同一版本 */
  const version = ref<number | null>(null)
  const dismissedVersion = ref<number | null>(null)
  /** 当前计数所属库；换库后响应乱序时用来丢弃过期结果 */
  const libraryId = ref<number | null>(null)

  /** 已成功加载的 `${libId}:${dataVersion}` */
  let loadedKey: string | null = null
  let inFlightKey: string | null = null
  let requestSeq = 0

  const visible = computed(() => suspectedCount.value > 0 && dismissedVersion.value !== version.value)

  function keyOf(libId: number, dataVersion: number): string {
    return `${libId}:${dataVersion}`
  }

  function reset(): void {
    requestSeq += 1
    suspectedCount.value = 0
    handledCount.value = 0
    version.value = null
    dismissedVersion.value = null
    libraryId.value = null
    loadedKey = null
    inFlightKey = null
  }

  async function load(libId: number, dataVersion: number): Promise<void> {
    if (libId <= 0) return
    const key = keyOf(libId, dataVersion)
    if (loadedKey === key || inFlightKey === key) return
    inFlightKey = key
    const seq = ++requestSeq
    try {
      const res = await fetchDuplicateCounts(libId)
      if (seq !== requestSeq) return
      libraryId.value = libId
      suspectedCount.value = res.suspectedCount
      handledCount.value = res.resolvedCount + res.ignoredCount
      version.value = dataVersion
      loadedKey = key
      inFlightKey = null
    } catch {
      // 提示类数据读不到就静默：不把顶栏/设置页变成报错现场，等版本变化或下次进入再取
      if (seq === requestSeq) inFlightKey = null
    }
  }

  /** 按当前任务快照补一次加载（扫描中不取，半截计数会闪；已加载/在途去重） */
  function ensureLoaded(): void {
    const s = tasks.stats
    if (!s) return
    if (s.scan.status === 'scanning') return
    const libId = s.library?.id ?? 0
    if (libId <= 0) return
    void load(libId, s.dataVersion)
  }

  /** 弹窗/接口返回最新计数时立刻同步（当前库） */
  function applyCounts(counts: DuplicateCountSummary): void {
    suspectedCount.value = counts.suspectedCount
    handledCount.value = counts.resolvedCount + counts.ignoredCount
  }

  /** 顶栏「先不处理」：只对当前数据版本生效，新版本带出新候选会再提示 */
  function dismiss(): void {
    dismissedVersion.value = version.value
  }

  watch(
    () => {
      const s = tasks.stats
      if (!s) return null
      return { dataVersion: s.dataVersion, status: s.scan.status, libId: s.library?.id ?? 0 }
    },
    (next, prev) => {
      if (!next) return
      if (prev && next.libId !== prev.libId) reset()
      if (next.status === 'scanning') return
      void load(next.libId, next.dataVersion)
    },
    { immediate: true },
  )

  // 选中库先于 stats 快照更新：立刻清掉旧库计数，防止设置页卡片短暂显示上一条库的数字
  watch(selectedLibraryId, (id) => {
    if (id !== null && libraryId.value !== null && id !== libraryId.value) reset()
  })

  return {
    suspectedCount,
    handledCount,
    version,
    visible,
    ensureLoaded,
    applyCounts,
    dismiss,
    reset,
  }
})
