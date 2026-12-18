/**
 * Pinia Store：资产区间缓存（照片墙「全量骨架 + 按需加载」的数据层）
 *
 * 设计背景（C 方案：滚动条 = 全库精确高度，跳转后上下自由）：
 * 照片墙的总行数/总高度可由「月份分组 + 列数」精确预计算（见 GridScroller），
 * 滚动条因此覆盖整个库；本 store 负责「按需拉取任意全局位置区间」并缓存：
 *
 *   1. 缓存按「页」组织：全局倒序流以 PAGE 条为一页，页起点为键
 *      （页起点恒为 PAGE 的整数倍，任意区间请求都能复用到整页）
 *   2. getRange(start, end)：命中返回数组；缺页返回 null（网格渲染占位骨架）
 *   3. ensureRange(start, end)：缺页则发起请求（幂等 + 加载中去重，滚动风暴安全）
 *   4. 跳转 = 设置目标位置后滚动到对应行，可视区自动触发 ensureRange，
 *      不再需要「重置 items + 归零」的旧模型
 */
import { defineStore } from 'pinia'
import { computed, reactive, ref } from 'vue'
import { fetchAssets, fetchDates } from '../api/client'
import { findAssetsByIds } from '../utils/asset-index'
import { useFilterStore } from './filter'
import type { AssetDto, MonthGroup } from '../types'

/** 缓存页大小（条）。越大越省请求但首屏越重；120 与旧分页一致 */
const PAGE = 120

export const useAssetStore = defineStore('assets', () => {
  /** 来源筛选（跨 store 读同一个口径；在动作里取，避免 store 定义期就建立依赖） */
  const filterStore = useFilterStore()
  /** 月份分组（倒序：最新在前），来自 /api/dates；骨架/总数/跳转定位的数据源 */
  const months = ref<MonthGroup[]>([])
  /** 全库资产总数（= Σ months.count；照片墙「共 N 项」与骨架行数用） */
  const totalCount = computed(() => months.value.reduce((s, m) => s + m.count, 0))

  /** 页缓存：key = 页全局起点（PAGE 整数倍），value = 该页资产（倒序流切片） */
  const pages = reactive(new Map<number, AssetDto[]>())
  /** 加载中的页起点集合（并发去重：同页只发一个请求） */
  const pageLoading = reactive(new Set<number>())
  /** 是否有任一请求进行中（工具栏「加载中…」提示） */
  const loading = ref(false)
  /** 失败页起点集合（请求失败后静默，滚动离开再回来会重试） */
  const failed = reactive(new Set<number>())
  /** 失败页的失败时刻（ms）。配合 failed 做冷却：失败后 COOLDOWN 内不自动重试，
   *  否则 ensureRange 每次滚动都会重发同一页 —— 某页 500 后就是请求风暴（审查 C-20） */
  const failedAt = new Map<number, number>()
  const FAILED_RETRY_COOLDOWN_MS = 15000
  /** 删除等数据变更后，使变更前发出的分页响应失效，避免旧数据回写缓存 */
  let dataVersion = 0
  let monthsRequestSequence = 0
  let requestSequence = 0
  const activeRequests = new Map<number, number>()
  /** 是否已成功拉过骨架（init 幂等：切回照片墙不重复请求 /api/dates） */
  let initialized = false
  /** 当前是否作为 GridScroller 的可见数据源（搜索态 / 其他页面 / KeepAlive 失活时为 false） */
  let active = true
  /** 隐藏期间收到数据变更刷新：只记脏，等重新可见时再拉日期和可视页 */
  let hiddenDirty = false
  /** 可视窗口的全局位置区间（GridScroller 虚拟行驱动；refresh 只重拉覆盖到的页） */
  let visibleRange: { start: number; end: number } | null = null

  /**
   * 删除进行中的标记集合：这些 id **照常占用网格位置**，只是渲染成「删除中」的样子。
   *
   * 为什么不能像早先那样直接调 removeAssets：removeAssets 会清掉受影响页并
   * **立刻重拉**（这是 R-01 的要求：页内少 k 条而页起点仍对齐，位置流会错位）。
   * 但删除请求这时还在后端跑（icloudpd 一趟十几秒），重拉 300ms 就回来了，
   * 拿到的还是**删除前**的数据 —— 被删的照片重新写回缓存，之后再没人清它，
   * 于是「删完还在，刷新才消失」，复活的还能被再次勾选，连删就乱套了。
   *
   * 为什么也不从渲染里过滤掉（2026-12-09 修正）：过滤会让该行少几格。行内是
   * flex 从左往右排、格子数由 `rows[i].end - rows[i].start` 决定，少了就露出空白，
   * 整行被删时就是一条贯穿的白带 —— 比「照片还在」更难看，而且用户会以为坏了。
   * 正确的做法是原地标记：位置不动，视觉上变暗 + 「删除中」，删完再一次性收缩。
   */
  const pendingIds = ref(new Set<number>())

  /** 当前已加载资产数（调试信息） */
  const loadedCount = computed(() => {
    let n = 0
    for (const arr of pages.values()) n += arr.length
    return n
  })

  /** 初始化月份分组（首次进入照片墙时由 GridScroller 调用） */
  function initMonths(list: MonthGroup[]): void {
    months.value = list
  }

  /** 取 [start, end) 区间的资产；缺页返回 null（调用方渲染占位并调 ensureRange） */
  function getRange(start: number, end: number): AssetDto[] | null {
    const out: AssetDto[] = []
    for (let p = Math.floor(start / PAGE) * PAGE; p < end; p += PAGE) {
      const arr = pages.get(p)
      if (!arr) return null // 任缺一页 → 整体视为未加载
      const from = Math.max(0, start - p)
      const to = Math.min(arr.length, end - p)
      if (from < to) out.push(...arr.slice(from, to))
    }
    return out
  }

  /** 确保 [start, end) 区间已加载：缺页发起请求（幂等；已加载/加载中/失败重试均处理） */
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
      const requestVersion = dataVersion
      const requestId = ++requestSequence
      activeRequests.set(p, requestId)
      fetchAssets({
        offset: p,
        limit: PAGE,
        source: filterStore.apiSource,
        type: filterStore.apiType,
      })
        .then((res) => {
          if (requestVersion !== dataVersion || activeRequests.get(p) !== requestId) return
          pages.set(p, res.items)
          failed.delete(p)
          failedAt.delete(p)
        })
        .catch(() => {
          if (requestVersion === dataVersion && activeRequests.get(p) === requestId) {
            failed.add(p)
            failedAt.set(p, Date.now())
          }
        })
        .finally(() => {
          if (activeRequests.get(p) !== requestId) return
          activeRequests.delete(p)
          pageLoading.delete(p)
          if (pageLoading.size === 0) loading.value = false
        })
    }
  }

  /** 首次加载：拉第 0 页（照片墙顶部 = 最新） */
  async function loadFirstPage(): Promise<void> {
    if (pages.has(0) || pageLoading.has(0)) return
    ensureRange(0, PAGE)
  }

  /** 初始化：拉月份分组（全量骨架数据源，决定滚动条长度）→ 首屏数据。
   * 由 GridScroller onMounted / 数据源切换时调用；幂等（已初始化且未标脏时直接返回，
   * 切回照片墙不会重复请求 /api/dates）。照片墙与搜索结果共用同一入口。 */
  async function init(): Promise<void> {
    if (hiddenDirty) {
      await refresh()
      return
    }
    if (initialized) return
    const requestId = ++monthsRequestSequence
    try {
      const res = await fetchDates({ source: filterStore.apiSource, type: filterStore.apiType })
      if (requestId !== monthsRequestSequence) return
      initMonths(res.items)
      initialized = true
    } catch {
      if (requestId !== monthsRequestSequence) return
      // 首次拉取失败时保留已有骨架，避免临时网络错误让缓存视图塌空。
    }
    if (!initialized) {
      await loadFirstPage()
      return
    }
    const total = months.value.reduce((sum, m) => sum + m.count, 0)
    for (const start of hotPageStarts(total)) ensureRange(start, start + PAGE)
  }

  /**
   * 整库重置（切换激活库时调用）：骨架 + 全部页缓存清空，等同「换一个数据源」。
   *
   * 与 refresh() 的分工：refresh 是同一库内的增量对齐——保留当前视口对应的页起点，
   * 清空后按同一批位置就地重拉；而切库后行数、内容整体换了，旧页起点没有任何对齐
   * 意义，必须全清。清空后由重建的 GridScroller 走 init() 从第 0 页重新起步。
   *
   * 在途响应靠 dataVersion / monthsRequestSequence 两个守卫作废：旧库的分页响应
   * 晚到也不会写进新库的缓存（monthsRequestSequence++ 同时让 init 的响应变新）。
   */
  function reset(): void {
    dataVersion++
    monthsRequestSequence++
    activeRequests.clear()
    pageLoading.clear()
    failed.clear()
    failedAt.clear()
    pages.clear()
    loading.value = false
    months.value = []
    pendingIds.value = new Set() // 换库了，旧库的隐藏 id 没有任何意义
    initialized = false
    hiddenDirty = false
    visibleRange = null
  }

  /** 由 GridScroller 调用：当前是否作为可见数据源 */
  function setActive(value: boolean): void {
    active = value
  }

  /** 由 GridScroller 调用：记录当前可视窗口的全局位置区间 */
  function setVisibleRange(start: number, end: number): void {
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return
    visibleRange = { start, end }
  }

  /**
   * 本次刷新需要立即重拉的页起点：
   *  - 只有可见视图才发请求（隐藏时由 refresh 标记 hiddenDirty，恢复可见再拉）；
   *  - 只重拉当前可视窗口覆盖的页（含 overscan），其余页清掉后滚动到时由 ensureRange 按需重拉；
   *  - 首屏/无可见窗口时兜底拉第 0 页（含空库：保持旧行为用 /api/assets 拿空结果）。
   */
  function hotPageStarts(total: number): number[] {
    if (!active) return []
    const starts = new Set<number>()
    if (visibleRange) {
      const from = Math.max(0, Math.floor(visibleRange.start / PAGE) * PAGE)
      const to = Math.min(total, visibleRange.end)
      for (let p = from; p < to; p += PAGE) starts.add(p)
    }
    if (starts.size === 0) starts.add(0)
    return [...starts].filter((p) => p < total || (p === 0 && total === 0))
  }

  /**
   * 数据变更后的增量刷新（取代旧版「收集所有已加载页 → 全清 → 全部重拉」）：
   *   - 隐藏中（搜索态 / 设置页等）：只记 hiddenDirty，不请求 /api/dates 与分页；
   *   - 可见中：拉最新月份骨架，清空旧位置流缓存，只立即重拉当前可视页；
   *     其余页变为缺失状态，滚动到可视区时由 GridScroller 的 ensureRange 按需加载。
   */
  async function refresh(): Promise<void> {
    if (!active) {
      hiddenDirty = true
      // 作废隐藏前发出的在途分页响应，避免旧数据写回（页缓存保留到恢复可见时统一替换）
      dataVersion++
      activeRequests.clear()
      pageLoading.clear()
      loading.value = false
      return
    }
    const requestId = ++monthsRequestSequence
    const res = await fetchDates({ source: filterStore.apiSource, type: filterStore.apiType })
    if (requestId !== monthsRequestSequence) return
    if (!active) {
      // 请求途中切到搜索/其他页面：不要覆盖数据与 hiddenDirty，等恢复可见再统一刷新
      hiddenDirty = true
      return
    }
    hiddenDirty = false
    initialized = true
    dataVersion++
    activeRequests.clear()
    pageLoading.clear()
    failed.clear()
    failedAt.clear()
    pages.clear()
    loading.value = false
    initMonths(res.items)
    const total = res.items.reduce((sum, month) => sum + month.count, 0)
    for (const start of hotPageStarts(total)) {
      ensureRange(start, start + PAGE)
    }
  }

  /** 重新可见时由 GridScroller 调用：隐藏期间有数据变更则补一次刷新 */
  function resume(): Promise<void> {
    if (!active || !hiddenDirty) return Promise.resolve()
    return refresh()
  }

  /** 删除成功后同步本地状态（调用方负责调 API 与清空选中，这里只做缓存一致性）：
   *  ① 已加载页缓存移除被删资产（找不到 → 整体失效，靠下次 init 重拉）
   *  ② 月份分组 count 减 + offset 重算（骨架行数/总高度自动变化）
   *  ③ 受影响页及其后页失效重拉，保证全局位置流对齐 */
  function removeAssets(ids: number[]): void {
    const idSet = new Set(ids)
    if (idSet.size === 0) return
    dataVersion++
    const retryPages = [...activeRequests.keys()]
    for (const p of retryPages) {
      activeRequests.delete(p)
      pageLoading.delete(p)
    }
    loading.value = pageLoading.size > 0

    // ① 月份统计必须在页清理之前：页清理会把被删 id 从 pages 移除，
    //    之后再遍历就永远匹配不到（B1 修复曾先清理后统计，导致月份 count 不更新）
    const ymDelta = new Map<string, number>()
    for (const arr of pages.values()) {
      for (const a of arr) {
        if (idSet.has(a.id)) {
          const ym = (a.takenAtLocal ?? a.dateTaken).slice(0, 7)
          ymDelta.set(ym, (ymDelta.get(ym) ?? 0) + 1)
        }
      }
    }

    // ② 找到包含被删资产的最小页起点（最先受影响的页）
    let minPage = Infinity
    for (const [p, arr] of pages) {
      for (const a of arr) {
        if (idSet.has(a.id)) {
          minPage = Math.min(minPage, p)
          break
        }
      }
    }

    // 跨数据源删除：被删资产不在本 store 已加载缓存里（照片在另一个视图删除，
    // 本视图尚未滚到/加载它）。删除使全局位置流前移，本缓存里「删除点之后」的页
    // 与骨架月份 count 都已错位且无法定位删除点 → 整体失效，靠下次 init 重拉。
    if (minPage === Infinity) {
      pages.clear()
      pageLoading.clear()
      failed.clear()
      failedAt.clear()
      loading.value = false
      months.value = []
      return
    }

    if (ymDelta.size > 0) {
      let acc = 0
      months.value = months.value
        .map((m) => ({ ...m, count: m.count - (ymDelta.get(m.ym) ?? 0) }))
        .filter((m) => m.count > 0) // 整月删光 → 移除该月（不再产生空头行）
        .map((m) => ({ ...m, offset: (acc += m.count) - m.count }))
    }

    // ③ 页缓存处理（审查 B1：删除后全局位置流前移，删除点之后的页缓存
    //    内容全部错位——旧实现只移除被删 id，向下滚动会看到"删除前"的旧内容）
    //    - 该页整页丢弃并立即重拉（R-01），该页之后的所有页清空（内容已整体错位），滚动到那里时按需重拉
    // R-01 修复：受影响页必须整页丢弃，不能「filter 后原地保留」。
    // 页内少 k 条但页起点仍按 PAGE 对齐 → 该页之后的位置前移了 k 位却无人持有，
    // 页尾 k 个全局位置永久空白（滚动到底也不补，只能整页刷新）。
    pages.delete(minPage)
    for (const p of [...pages.keys()]) {
      if (p > minPage) pages.delete(p)
    }
    // 受影响页立即重拉（代价一次请求），保证位置流严格对齐
    retryPages.push(minPage)

    for (const p of retryPages) ensureRange(p, p + PAGE)
  }
  /**
   * 标记为「删除中」（删除开始时调用）：照片原地变暗，位置不动、缓存不动、不触发重拉。
   *
   * 与 removeAssets 的分工：本函数只影响**渲染样式**，位置流、骨架计数、缓存全都不变，
   * 所以后端还在删的时候重拉数据也不会让它「复活」；等后端确认后再调 removeAssets
   * 做真正的对齐（收缩）。删失败则 clearHidden 让它们恢复正常外观。
   */
  function hideAssets(ids: number[]): void {
    if (ids.length === 0) return
    const next = new Set(pendingIds.value)
    for (const id of ids) next.add(id)
    pendingIds.value = next
  }

  /** 解除「删除中」标记（不传参 = 全部解除）。删除失败 / 结果落定后调用 */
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

  /** 按 id 找已加载的资产。
   *
   * 用途：删除确认弹窗要统计「选中项里有几个在云端目录」，而 `source` 是**打开那一刻**
   * 快照里的字段，没有别的查询途径。选中项必然都在已加载页里（用户只能选看得见的），
   * 所以遍历 pages 就够；找不到的不计入（调用方按「未知来源」处理，保守按云端算）。
   * 实现见 utils/asset-index.ts（与搜索结果共用同一口径）。
   */
  function findByIds(ids: number[]): Map<number, AssetDto> {
    return findAssetsByIds(pages, ids)
  }

  return {
    months,
    totalCount,
    pages,
    loading,
    loadedCount,
    pendingIds,
    initMonths,
    getRange,
    ensureRange,
    removeAssets,
    hideAssets,
    clearHidden,
    loadFirstPage,
    init,
    refresh,
    resume,
    reset,
    setActive,
    setVisibleRange,
    findByIds,
  }
})
