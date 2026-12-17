/**
 * Pinia Store：搜索结果（照片墙化数据源，与 assets store 同构）
 *
 * 设计背景（搜索照片墙化）：
 * 搜索结果 = 按拍摄时间倒序的「匹配资产流」。这与照片墙的「全库倒序流」在
 * 数据结构上完全一致（月份分组 + 全局 offset + 按页拉取），只是数据源不同：
 * 照片墙用 assets store（/api/assets + /api/dates），搜索用本 store（/api/search）。
 * 因此本 store 实现与 assets store 完全相同的接口（GridDataSource），
 * GridScroller 抽象后可直接复用作搜索结果的虚拟滚动照片墙。
 *
 * 与 assets store 的差异：
 *  - 查询词变化 → 旧响应作废（searchSeq 版本守卫）：快速连续输入不会串结果
 *  - total/months 来自搜索 API 的匹配集聚合（首次响应带回并缓存，幂等）
 *  - 选中集不归本 store，由独立的 selection store 持有（审查 C-17）；其生命周期
 *    绑定「当前数据集」——GridView 切数据集（进/退搜索、换词）时统一清空
 */
import { defineStore } from 'pinia'
import { computed, reactive, ref } from 'vue'
import { searchAssets } from '../api/client'
import { useFilterStore } from './filter'
import { findAssetsByIds } from '../utils/asset-index'
import type { AssetDto, MonthGroup } from '../types'

/** 缓存页大小（条）。与 assets store 一致：120 一条，页起点 = PAGE 整数倍 */
const PAGE = 120

export const useSearchStore = defineStore('search', () => {
  /** 来源筛选：搜索结果必须与照片墙同口径 */
  const filterStore = useFilterStore()
  /** 当前查询词（GridView 搜索框 v-model → setQuery 写入） */
  const query = ref('')
  /** 匹配集月份分组（搜索 API 返回，骨架数据源） */
  const months = ref<MonthGroup[]>([])
  /** 匹配总数（搜索 API 返回 COUNT *；滚动条长度 + 「共 N 项」） */
  const totalCount = ref(0)

  /** 页缓存：key = 匹配流全局起点（PAGE 整数倍），value = 该页资产 */
  const pages = reactive(new Map<number, AssetDto[]>())
  /** 加载中的页起点集合（并发去重） */
  const pageLoading = reactive(new Set<number>())
  /** 是否有任一请求进行中（工具栏「加载中…」提示） */
  const loading = ref(false)
  /** 失败页起点集合（失败后静默，滚动离开再回来重试） */
  const failed = reactive(new Set<number>())
  /** 失败页的失败时刻（ms）。配合 failed 做冷却：失败后 COOLDOWN 内不自动重试，
   *  否则 ensureRange 每次滚动都会重发同一页（审查 C-20） */
  const failedAt = new Map<number, number>()
  const FAILED_RETRY_COOLDOWN_MS = 15000
  /**
   * 整次搜索的显式错误（修复审查 F-05）：
   * 首屏（offset 0）请求失败 = 搜索真异常（后端 500 / 网络断），
   * 不能伪装成「没有结果」——GridView 提示条据此显示「搜索失败，请重试」。
   */
  const searchError = ref<string | null>(null)

  /** 当前已加载资产数（调试信息） */
  const loadedCount = computed(() => {
    let n = 0
    for (const arr of pages.values()) n += arr.length
    return n
  })

  /**
   * 删除进行中的标记集合（与 assets store 同义）：这些 id 照常占位，仅渲染成「删除中」。
   * 这里同样不能直接 removeAssets —— 它会立刻重拉，而后端还在删，重拉拿到的是
   * 删除前的数据，被删项会「复活」。详见 assets.pendingIds 的注释。
   */
  const pendingIds = ref(new Set<number>())

  /** 查询词版本守卫：换词后一切在途响应作废（防止串结果） */
  let searchSeq = 0
  /** 数据版本守卫：删除后使在途分页响应作废（防止旧数据回写缓存，与 assets store 的 dataVersion 同义） */
  let dataVersion = 0

  function resetResults(): void {
    searchSeq++
    pages.clear()
    pageLoading.clear()
    failed.clear()
    failedAt.clear()
    totalCount.value = 0
    months.value = []
    pendingIds.value = new Set() // 换词/重检了，旧的隐藏 id 不再有意义
    loading.value = false
    searchError.value = null
  }

  /** 设置查询词并重置（GridView 防抖后调用）；不自动发请求，由 init() 驱动 */
  function setQuery(q: string): void {
    query.value = q
    resetResults()
  }

  /** 初始化（GridScroller onMounted / 数据源切换时调用）：
   * 清空旧结果缓存 → 拉第一页（响应带回 total/months，骨架自动就绪） */
  async function init(): Promise<void> {
    resetResults()
    if (query.value.trim().length >= 3) ensureRange(0, PAGE)
  }

  /** 取 [start, end) 区间的匹配资产；缺页返回 null（调用方渲染占位并调 ensureRange） */
  function getRange(start: number, end: number): AssetDto[] | null {
    const out: AssetDto[] = []
    for (let p = Math.floor(start / PAGE) * PAGE; p < end; p += PAGE) {
      const arr = pages.get(p)
      if (!arr) return null
      const from = Math.max(0, start - p)
      const to = Math.min(arr.length, end - p)
      if (from < to) out.push(...arr.slice(from, to))
    }
    return out
  }

  /** 确保 [start, end) 区间已加载：缺页发起搜索请求（幂等 + 加载中去重） */
  function ensureRange(start: number, end: number): void {
    const need: number[] = []
    const now = Date.now()
    for (let p = Math.floor(start / PAGE) * PAGE; p < end; p += PAGE) {
      if (pages.has(p) || pageLoading.has(p)) continue
      // C-20：失败的页在冷却期内跳过（不随每次滚动重发），冷却结束才允许重试
      if (failed.has(p) && now - (failedAt.get(p) ?? 0) < FAILED_RETRY_COOLDOWN_MS) continue
      need.push(p)
    }
    if (need.length === 0) return
    loading.value = true
    for (const p of need) {
      pageLoading.add(p)
      const seq = searchSeq
      const requestVersion = dataVersion
      searchAssets(query.value, {
        offset: p,
        limit: PAGE,
        source: filterStore.apiSource,
        type: filterStore.apiType,
      })
        .then((res) => {
          if (seq !== searchSeq || requestVersion !== dataVersion) return // 换词或删除后 → 丢弃过期响应
          pages.set(p, res.items)
          failed.delete(p)
          failedAt.delete(p)
          if (p === 0) searchError.value = null // 首屏成功 → 清除整次搜索错误
          // 骨架数据（total/months）以首屏响应为准：后端仅 offset=0 时计算聚合
          // （审查优化），后续页 total=0/months=[] 不再覆盖首屏值，避免滚动条长度/
          // 「共 N 项」/月份分组被清零。
          if (p === 0) totalCount.value = res.total
          if (res.months.length > 0) months.value = res.months
        })
        .catch((err) => {
          if (seq !== searchSeq || requestVersion !== dataVersion) return
          failed.add(p)
          failedAt.set(p, Date.now())
          // F-05：首屏失败 = 搜索真异常（后端 500 / 网络断）→ 显式错误态，
          // 不再伪装成「没有结果」；滚动中后续页失败仍走静默 + 回来重试
          if (p === 0) {
            searchError.value = err instanceof Error ? err.message : '搜索失败，请重试'
          }
        })
        .finally(() => {
          if (seq !== searchSeq || requestVersion !== dataVersion) return // 换词或删除后旧响应作废：不碰新请求的 pageLoading/loading
          pageLoading.delete(p)
          if (pageLoading.size === 0) loading.value = false
        })
    }
  }

  /** 清除整次搜索错误（GridView 重试按钮调用，随后重新 init） */
  function clearSearchError(): void {
    searchError.value = null
  }

  /** 删除成功后同步匹配流缓存（与 assets.removeAssets 同构）：
   *  被删资产若在已加载页里 → 增量移除月份 count + 失效受影响页；找不到（照片在
   *  照片墙删除、搜索尚未加载到它）→ 整体失效，靠下次 init 重拉。 */
  function removeAssets(ids: number[]): void {
    const idSet = new Set(ids)
    if (idSet.size === 0) return
    dataVersion++
    pageLoading.clear()
    failed.clear()
    failedAt.clear()
    loading.value = false

    // 月份统计必须在页清理之前（先统计后清理，否则匹配不到）
    const ymDelta = new Map<string, number>()
    for (const arr of pages.values()) {
      for (const a of arr) {
        if (idSet.has(a.id)) {
          const ym = (a.takenAtLocal ?? a.dateTaken).slice(0, 7)
          ymDelta.set(ym, (ymDelta.get(ym) ?? 0) + 1)
        }
      }
    }

    // 找到包含被删资产的最小页起点
    let minPage = Infinity
    for (const [p, arr] of pages) {
      for (const a of arr) {
        if (idSet.has(a.id)) {
          minPage = Math.min(minPage, p)
          break
        }
      }
    }

    if (minPage === Infinity) {
      pages.clear()
      totalCount.value = 0
      months.value = []
      return
    }

    if (ymDelta.size > 0) {
      let acc = 0
      months.value = months.value
        .map((m) => ({ ...m, count: m.count - (ymDelta.get(m.ym) ?? 0) }))
        .filter((m) => m.count > 0) // 整月删光 → 移除该月（不再产生空头行）
        .map((m) => ({ ...m, offset: (acc += m.count) - m.count }))
      totalCount.value = months.value.reduce((s, m) => s + m.count, 0)
    }

    // 受影响页及其后页失效，受影响页立即重拉（保证匹配流位置对齐）
    pages.delete(minPage)
    for (const p of [...pages.keys()]) {
      if (p > minPage) pages.delete(p)
    }
    if (query.value.trim().length >= 3) ensureRange(minPage, minPage + PAGE)
  }

  /** 乐观隐藏（删除开始时调用）：只影响渲染，不碰缓存、不重拉 */
  function hideAssets(ids: number[]): void {
    if (ids.length === 0) return
    const next = new Set(pendingIds.value)
    for (const id of ids) next.add(id)
    pendingIds.value = next
  }

  /** 解除乐观隐藏（不传参 = 全部解除） */
  function clearHidden(ids?: number[]): void {
    if (ids === undefined) {
      if (pendingIds.value.size > 0) pendingIds.value = new Set()
      return
    }
    if (ids.length === 0 || pendingIds.value.size === 0) return
    const next = new Set(pendingIds.value)
    for (const id of ids) next.delete(id)
    pendingIds.value = next
  }

  /** 按 id 找已加载资产（删除确认弹窗统计云端数量用，口径同 assets.findByIds） */
  function findByIds(ids: number[]): Map<number, AssetDto> {
    return findAssetsByIds(pages, ids)
  }

  return {
    months,
    totalCount,
    pages,
    loading,
    searchError,
    loadedCount,
    pendingIds,
    getRange,
    ensureRange,
    removeAssets,
    hideAssets,
    clearHidden,
    setQuery,
    init,
    resetResults,
    clearSearchError,
    findByIds,
  }
})
