<script setup lang="ts">
/**
 * GridView —— 照片墙视图（路由 '/'）
 *
 * 两个状态（数据源切换，组件不销毁）：
 *  ① 默认：GridScroller + assets store（全库虚拟滚动照片墙）
 *  ② 搜索：GridScroller + search store（搜索结果照片墙：匹配集虚拟滚动 +
 *     月份分组 + 吸顶日期，与照片墙同一套渲染模型，见 search store 注释）
 *
 * 设计要点：
 *  - 搜索框常驻顶部，聚焦即进入搜索态；Esc / 清除按钮退出并恢复照片墙。
 *  - 防抖 300ms：避免每个按键都请求后端。
 *  - 搜索结果不再固定 100 条截断：后端分页（offset）+ total，搜索 store
 *    按页拉取全量匹配流，虚拟滚动浏览（搜「2025」几千条也流畅）。
 *  - 删除照片墙/搜索态均可；但**选中只在当前数据集内有效**：数据集一变（进搜索 /
 *    退出搜索 / 搜索换词）就整批清空（见下方 datasetKey）。否则会出现「选中的照片
 *    不在当前这面墙里，顶栏却仍显示已选 N 项」——删了都不知道删的是哪几张。
 */
import { computed, nextTick, ref, watch } from 'vue'
import { deleteAssets, RequestTimeoutError } from '../api/client'
import { cloudDeleteRescanResultDetail, scheduleCloudDeleteHint } from '../utils/cloudDeleteNotice'
import { useAssetStore } from '../stores/assets'
import { useFilterStore } from '../stores/filter'
import { useSearchStore } from '../stores/search'
import { useSelectionStore } from '../stores/selection'
import { toast } from '../stores/toast'
import DeleteConfirm from '../components/DeleteConfirm.vue'
import GridScroller from '../components/GridScroller.vue'

/** 组件名：供 KeepAlive include 匹配（见 App.vue），缓存后返回详情页不重建照片墙 */
defineOptions({ name: 'GridView' })

const assetStore = useAssetStore()
const filterStore = useFilterStore()
const searchStore = useSearchStore()
const selectionStore = useSelectionStore()

/** 搜索关键词（输入框 v-model） */
const query = ref('')
/** 是否已执行过搜索（区分「未搜索」与「搜索无结果」，避免初始态误报无结果） */
const hasSearched = ref(false)
/** 删除确认弹框 + 删除请求进行中 */
const confirmDeleteOpen = ref(false)
const deleting = ref(false)
/** GridScroller 实例：换关键词时手动回到顶部（同一数据源内切换，组件 watch 不触发） */
const scroller = ref<{ scrollToTop: () => void } | null>(null)
const emit = defineEmits<{ deleted: [] }>()
/** 防抖计时器句柄 */
let debounceTimer: number | undefined

/**
 * 选中项里有几项在云端目录——决定删除确认弹窗要不要出现云端二次确认。
 *
 * 为什么按 `source` 判断而不是「有没有进过云端」：source 就是「文件现在放在哪」。
 * 迁移过的视频 source 已变成 import（云端那份早删了），导入目录的照片同理，
 * 它们都不该进云端删除流程。找不到的（极端情况下页缓存已失效）按云端算，保守。
 *
 * 不报体积：AssetDto 不带 file_size（列表用不上），弹窗只报条数，
 * 配合「这 N 项会同时从 iCloud 云端删除」已经足够让用户判断。
 */
const selectedStats = computed(() => {
  const ids = [...selectionStore.selectedIds]
  const found = searchActive.value ? searchStore.findByIds(ids) : assetStore.findByIds(ids)
  let cloudCount = 0
  for (const id of ids) {
    const a = found.get(id)
    if (!a || a.source === 'icloud') cloudCount++
  }
  return { cloudCount }
})

/** 输入框里是否有内容（决定 ✕ 清除按钮与过短提示是否显示，与「是否切到搜索数据源」解耦） */
const hasInput = computed(() => query.value.trim().length > 0)

/** 是否处于搜索态：只在「真正执行过一次搜索」后成立（≥3 字符 + 防抖）。
 *  审查 C-21：旧实现 `query.trim().length > 0 || hasSearched` 会让第 1 个字符就切到
 *  searchStore（months 恒空）→ 整面墙空白，且 1~2 字符时同时显示「请至少输入 3 个字符」
 *  与「没有匹配内容」。改为只有 hasSearched 才切数据源。 */
const searchActive = computed(() => hasSearched.value)

/** 搜索词是否过短（trigram 需要至少 3 字符） */
const tooShort = computed(() => hasInput.value && query.value.trim().length < 3)

/**
 * 数据集标识：照片墙 = 'grid'；搜索态 = 搜索词。
 *
 * 它变化 == 「墙上展示的照片整体换了一批」，此时旧选中必须整批作废：
 *  - 墙里选了 3 张 → 进搜索：那 3 张多半不在结果里，顶栏却还写「已选 3 项」；
 *  - 搜索里选了 2 张 → 回墙：照片确实还在，但淹没在成千上万张里，看不出选了谁；
 *  - 搜索态换词（2024 → 2025）：同理，旧结果里的选中已不可见。
 *
 * 用「一个 key + 一个 watch」而不是在三个分支里各写一次 clearSelection：
 * 换词这种「数据源没变、但数据变了」的切换最容易漏，集中成一处才不会漏。
 * watch 默认 flush='pre'，在 DOM 更新前执行，所以不会闪一帧「已选 N 项」。
 */
const datasetKey = computed(() => (searchActive.value ? `s:${query.value.trim()}` : 'grid'))
watch(datasetKey, () => selectionStore.clearSelection())

/**
 * 来源筛选切换 = 换了一批数据（骨架与首屏都要重拉）。
 *
 * 不做「就地过滤已缓存页」：分页是按全局位置切的，筛掉一半后 offset 全部错位，
 * 滚动到中段就会看到空洞。直接 reset + init 是最便宜也最不会错的做法。
 * 走的是和「换搜索词」同一套动作（清选中 → 归零 → 重新 init），行为可预期。
 */
watch(
  // 来源与类型各自独立，但动作完全一样（清选中 → 归零 → 重新 init），
  // 所以用数组形式监听两个 getter；注意不能写成 `() => [a, b]`，
  // 那样每次都返回新数组，watch 会按引用比较、变成恒定触发。
  [() => filterStore.source, () => filterStore.type],
  () => {
    selectionStore.clearSelection()
    if (searchActive.value) {
      void searchStore.init()
    } else {
      assetStore.reset()
      void assetStore.init()
    }
    // 等数据源 props 更新后再归零，否则会把归零打到旧数据源上
    void nextTick(() => scroller.value?.scrollToTop())
  },
)

/** 搜索无结果（墙区中央空态条件；「未搜索」/「过短」都不算空结果） */
const emptyResult = computed(
  () =>
    searchActive.value && !searchStore.loading && !searchStore.searchError && searchStore.totalCount === 0,
)

/**
 * 筛选空态（非搜索态）：来源 / 类型组合后一条都没有。
 *
 * 为什么要说一句：选「导入 + 实况」这类组合时，库里很可能真的是空的。
 * 一片空白与「加载失败」「照片全丢了」在视觉上无法区分，给个提示 + 一键清除
 * 比让用户自己猜便宜得多。用 totalCount 而不是 months.length，后者在骨架
 * 还没回来时也是 0，会先闪一下。
 */
const filterEmpty = computed(
  () =>
    !searchActive.value &&
    (filterStore.source !== 'all' || filterStore.type !== 'all') &&
    !assetStore.loading &&
    assetStore.totalCount === 0,
)

/** 输入监听：防抖 300ms 后执行（对标搜索框"边输边出"体验） */
watch(query, (q) => {
  window.clearTimeout(debounceTimer)
  const t = q.trim()
  if (t.length === 0) {
    // 清空输入 → 立即退出搜索态（数据源切回照片墙，search store 保留待下次）
    hasSearched.value = false
    searchStore.setQuery('')
    return
  }
  if (t.length < 3) {
    // C-21：过短不进搜索态、不发请求，只显示「请至少输入 3 个字符」。
    // 同时清掉可能残留的旧搜索结果视图，让照片墙立即回来（而不是停在半空）。
    hasSearched.value = false
    searchStore.setQuery('')
    return
  }
  debounceTimer = window.setTimeout(() => {
    const alreadySearching = hasSearched.value
    hasSearched.value = true
    searchStore.setQuery(t)
    // 换关键词 = 同一数据源内重新查询，GridScroller 的数据源 watch 不会触发，
    // 滚动位置要手动归零，否则新结果更少时会停在末尾空白处。
    // 必须等 nextTick：props.dataSource 的切换在组件更新时生效，
    // 立刻调用可能还把滚动归零打到照片墙上（连带把它缓存的滚动位置写成 0）
    void nextTick(() => scroller.value?.scrollToTop())
    // 首次进入搜索态：由 GridScroller 的 dataSource watch 统一调用 searchStore.init()
    // （这里再调一次会并发发两条相同的 /api/search，前一条被序号守卫丢弃）；
    // 已在搜索态换词时 props.dataSource 引用没变，watch 不触发，需要在这里初始化新结果。
    if (alreadySearching) void searchStore.init()
  }, 300)
})

/** 删除确认 → API → store 同步 → 通知 App 刷新顶栏统计
 *
 * `deleteCloud` 由弹窗回传：只在选中项含云端目录时才为 true（弹窗已要求二次勾选）。
 * 后端会再按 source 分一次流，所以即使这里传 true，import 组的项也不会碰云端。 */
/**
 * 打开删除确认弹窗；上一批还在删时给明确解释，而不是把按钮灰掉让人猜。
 *
 * 后端删除有 assertIdle 守卫，并发发起会直接 409；提前拦住比让用户看到报错好。
 */
function openDeleteConfirm(): void {
  if (deleting.value) {
    toast.info('上一批还在删除中，完成后才能继续删除。')
    return
  }
  confirmDeleteOpen.value = true
}

/**
 * 确认删除：选中项原地转成「删除中」，把页面还给用户，再等后端结果。
 *
 * 为什么不再让弹窗转圈等：后端是「云端删成功才删本地」的安全顺序，一批可能要十几秒
 * 到几分钟（实况要走 icloudpd 一趟）。现在点完立即关弹窗 + 底部进度条，
 * 页面照常可滚动、可点开别的照片，结果回来再把进度条原地改成成功/失败。
 *
 * 为什么是「变暗」而不是「消失」：两者都不能真的从缓存删（后端还没删完，一重拉就复活，
 * 这就是「删完还在、刷新才消失」的成因）；而如果只从渲染里过滤，行内格子数由
 * rows[i] 的区间决定，缺几个就在那一行露白，整行被删时是一条贯穿的白带。
 * 所以位置一律不动，只改外观，等后端确认后再由 removeAssets 一次性收缩。
 *
 * 失败要恢复：后端没删掉的必须还原成正常外观 + 重载回真实数据，
 * 否则用户会以为删了。失败是低频事件，直接重载当前数据源比逐项插回更稳。
 */
async function onConfirmDelete(deleteCloud: boolean): Promise<void> {
  const ids = [...selectionStore.selectedIds]
  if (ids.length === 0) return

  confirmDeleteOpen.value = false
  deleting.value = true
  selectionStore.clearSelection()
  // 只打「删除中」标记，不动缓存也不动位置：后端还在删，此时重拉会拿到「删除前」的数据，
  // 被删项会复活；而从渲染里摘掉又会让该行露空白（整行被删是一条白带）
  assetStore.hideAssets(ids)
  searchStore.hideAssets(ids)
  const progress = toast.loading(
    deleteCloud ? `正在删除 ${ids.length} 项（含 iCloud 云端原片）…` : `正在删除 ${ids.length} 项…`,
  )
  const stopRescanHint = deleteCloud ? scheduleCloudDeleteHint(progress) : () => {}

  try {
    const result = await deleteAssets(ids, deleteCloud)
    const rescanNote = cloudDeleteRescanResultDetail(result.outcomes)
    const failedIds = new Set((result.failed ?? []).map((f) => f.id))
    const cloudBad = (result.outcomes ?? []).filter(
      (o) => o.cloud === 'failed' || o.cloud === 'ambiguous' || o.cloud === 'skipped-local-missing',
    )
    const cloudBadIds = new Set(cloudBad.map((o) => o.id))
    // 本机副本不可信 ≠ 删失败：后端一个请求都没发给云端，本地与 DB 行都原样保留
    const localUntrusted = cloudBad.filter((o) => o.cloud === 'skipped-local-missing').length
    // 后端刻意保留的两种：本地文件删不掉（failedIds）、云端没删成（cloudBadIds）
    const keptIds = ids.filter((id) => failedIds.has(id) || cloudBadIds.has(id))
    const keptSet = new Set(keptIds)
    const removedCount = ids.length - keptIds.length
    // 后端已确认落定的那部分才对齐缓存；保留项解除隐藏、原样回到墙上
    const removedIds = ids.filter((id) => !keptSet.has(id))

    if (keptIds.length > 0) {
      assetStore.removeAssets(removedIds)
      searchStore.removeAssets(removedIds)
      // 整批清标记，不能只清 keptIds：成功项的 id 会永久留在集合里，
      // 而且下面的 refresh 会把保留项按真实数据重新拉回来，标记已无意义
      assetStore.clearHidden()
      searchStore.clearHidden()
      // 重载失败不能让流程掉进 catch——那会被误报成「整体失败」，而实际是部分成功
      await (searchActive.value ? searchStore.init() : assetStore.refresh()).catch(() => {})
      const reasons = [
        ...(rescanNote ? [rescanNote] : []),
        ...cloudBad.map((o) => o.note),
        ...(result.failed ?? []).map((f) => `${f.path}（${f.code}）`),
      ]
        .filter((x): x is string => Boolean(x))
        .slice(0, 8)
      toast.update(progress, {
        kind: 'warn',
        message:
          localUntrusted > 0
            ? `已删除 ${removedCount} 项；${keptIds.length} 项未删成，其中 ${localUntrusted} 项因本机副本不可信，云端原片没有删除。`
            : `已删除 ${removedCount} 项；${keptIds.length} 项未删成，文件与原片均已保留。`,
        detail: reasons.length > 0 ? reasons.join('\n') : undefined,
      })
    } else {
      // 全成功：后端已删完，此刻重拉拿到的一定是删除后的数据，不会再复活
      assetStore.removeAssets(ids)
      searchStore.removeAssets(ids)
      assetStore.clearHidden()
      searchStore.clearHidden()
      toast.update(progress, {
        kind: 'success',
        message:
          deleteCloud && (result.cloudDeleted ?? 0) > 0
            ? `已删除 ${removedCount} 项，其中 ${result.cloudDeleted} 项的 iCloud 云端原片也已删除。`
            : `已删除 ${removedCount} 项。`,
        detail: rescanNote ?? undefined,
      })
    }
    emit('deleted')
  } catch (err) {
    // 整体失败（扫描/同步占用、登录失效等）：后端一条都没动，把隐藏的全部放回去。
    // 重载本身失败就吞掉——再抛只会让用户看到一个和真正原因无关的错误。
    assetStore.clearHidden()
    searchStore.clearHidden()
    await (searchActive.value ? searchStore.init() : assetStore.refresh()).catch(() => {})
    toast.update(progress, {
      kind: 'error',
      message: err instanceof Error ? err.message : '删除失败，请检查后端服务',
      detail:
        err instanceof RequestTimeoutError
          ? deleteCloud
            ? '后台可能仍在删除云端原片，请稍后刷新确认，不要立即重复删除。'
            : '后台可能仍在处理，请稍后刷新确认后再重试。'
          : '照片和云端原片都还在原处，可以稍后重试。',
    })
  } finally {
    stopRescanHint()
    deleting.value = false
    // 兜底：任何分支漏掉都不会让照片永久隐身
    assetStore.clearHidden()
    searchStore.clearHidden()
  }
}

/** 清除搜索并退出（Esc / ✕ 按钮） */
function clearSearch(): void {
  window.clearTimeout(debounceTimer)
  query.value = ''
  hasSearched.value = false
  searchStore.setQuery('')
}

/** 搜索失败重试（F-05：真异常不再伪装成无结果，明确提示可重试） */
function retrySearch(): void {
  searchStore.clearSearchError()
  void searchStore.init()
}

/** Esc 退出搜索（有结果或有输入都清） */
function onKeydown(e: KeyboardEvent): void {
  if (e.key === 'Escape' && (searchActive.value || hasInput.value)) {
    clearSearch()
    ;(e.target as HTMLInputElement)?.blur?.()
  }
}
</script>

<template>
  <div class="grid-view" @keydown="onKeydown">
    <!-- 顶部搜索条（常驻） -->
    <div class="search-bar">
      <span class="search-icon">⌕</span>
      <input
        v-model="query"
        class="search-input"
        type="text"
        placeholder="搜索文件名或日期，如 IMG_9188、2024-09"
        spellcheck="false"
      />
      <button v-if="hasInput" class="search-clear" title="清除并退出搜索" @click="clearSearch">✕</button>
      <!-- 来源筛选（默认全部）：只影响浏览与搜索口径，不改变任何文件 -->
      <div class="source-seg seg" role="group" aria-label="按来源筛选">
        <button
          type="button"
          :class="{ on: filterStore.source === 'all' }"
          title="显示全部照片"
          @click="filterStore.setSource('all')"
        >
          全部
        </button>
        <button
          type="button"
          :class="{ on: filterStore.source === 'icloud' }"
          title="只显示云端备份目录（icloud/）里的照片"
          @click="filterStore.setSource('icloud')"
        >
          云端备份
        </button>
        <button
          type="button"
          :class="{ on: filterStore.source === 'import' }"
          title="只显示本地导入目录（import/）里的照片"
          @click="filterStore.setSource('import')"
        >
          本地导入
        </button>
      </div>
      <!-- 类型筛选：与来源是 AND 联动（如「iCloud + 实况」= 云端的实况照片）。
           两组各有一个「全部」，各自只清除自己那一维，互不影响 -->
      <div class="type-seg seg" role="group" aria-label="按类型筛选">
        <button
          type="button"
          :class="{ on: filterStore.type === 'all' }"
          title="不限类型（与左侧来源联动）"
          @click="filterStore.setType('all')"
        >
          全部
        </button>
        <button
          type="button"
          :class="{ on: filterStore.type === 'live' }"
          title="只显示实况照片（主图 + 配对视频视为一个资产）"
          @click="filterStore.setType('live')"
        >
          实况
        </button>
        <button
          type="button"
          :class="{ on: filterStore.type === 'video' }"
          title="只显示视频"
          @click="filterStore.setType('video')"
        >
          视频
        </button>
        <button
          type="button"
          :class="{ on: filterStore.type === 'photo' }"
          title="只显示普通图片（不含实况）"
          @click="filterStore.setType('photo')"
        >
          图片
        </button>
      </div>
      <!-- 搜索态行内反馈（不新增行）：过短提示 / 加载中 spinner，替代原独立提示条 -->
      <span v-if="tooShort" class="search-hint">请至少输入 3 个字符</span>
      <span v-else-if="searchActive && searchStore.loading" class="search-spinner" title="搜索中" />
      <!-- 删除按钮（照片墙/搜索态均显示）：无选中灰禁，选中亮蓝；位置=搜索栏一行 -->
      <span v-if="selectionStore.selectedCount > 0" class="sel-count"
        >已选 {{ selectionStore.selectedCount }} 项</span
      >
      <button
        class="del-btn"
        :disabled="selectionStore.selectedCount === 0"
        :title="
          selectionStore.selectedCount > 0
            ? `删除选中的 ${selectionStore.selectedCount} 个项目`
            : '未选中项目'
        "
        @click="openDeleteConfirm"
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M3 6h18M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2m3 0v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"
            stroke="currentColor"
            stroke-width="1.8"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
          <path d="M10 11v6M14 11v6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" />
        </svg>
      </button>
    </div>

    <!-- 照片墙 / 搜索结果：同一 GridScroller，数据源切换（组件不销毁，照片墙状态保留） -->
    <div class="grid-wrap">
      <GridScroller ref="scroller" :data-source="searchActive ? searchStore : assetStore" class="scroller" />
      <!-- 搜索态空态 / 错误态（墙区中央，替代原独立提示行）：覆盖层不拦截照片墙滚动 -->
      <div v-if="emptyResult" class="search-state">
        <div class="search-state-box">没有匹配「{{ query }}」的内容</div>
      </div>
      <div v-else-if="searchActive && searchStore.searchError" class="search-state">
        <div class="search-state-box">
          <!-- R-18：索引损坏时后端会给出「请重建索引」之类的可操作文案，直接展示 -->
          <span>{{ searchStore.searchError }}</span>
          <button class="ui-btn search-retry" type="button" @click="retrySearch">重试</button>
        </div>
      </div>
      <!-- 筛选空态：不给卡片也不给按钮。两组筛选控件就在上方搜索栏里，
           点一下「全部」比多一个「清除筛选」更直接，这里只留一行淡字说明 -->
      <div v-else-if="filterEmpty" class="search-state">
        <div class="filter-empty">
          <span class="filter-empty-main">当前筛选下没有内容</span>
          <span class="filter-empty-sub">试试上方的来源或类型</span>
        </div>
      </div>
    </div>

    <!-- 删除确认弹框（照片墙多选删除）。cloudCount>0 时弹窗会展开云端二次确认。
         注意：确认后弹窗立即关闭（乐观移除 + 顶部进度条），所以不需要「删除中」态 -->
    <DeleteConfirm
      v-if="confirmDeleteOpen"
      :count="selectionStore.selectedCount"
      :cloud-count="selectedStats.cloudCount"
      @confirm="onConfirmDelete"
      @cancel="confirmDeleteOpen = false"
    />
  </div>
</template>

<style scoped>
.grid-view {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}

/* 搜索条 */
.search-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 16px;
  flex-shrink: 0;
  border-bottom: 1px solid var(--border-card);
}
.search-icon {
  color: var(--text-2);
  font-size: 15px;
}
.search-input {
  flex: 1;
  max-width: 420px;
  background: var(--bg-field);
  border: 1px solid transparent;
  border-radius: 8px;
  padding: 7px 12px;
  color: var(--text-1);
  font-size: 13px;
  font-family: inherit;
  outline: none;
  transition:
    border-color 0.15s,
    background 0.15s;
}
.search-input::placeholder {
  color: var(--text-3);
}
.search-input:focus {
  background: var(--bg-field-hover);
  border-color: var(--accent-strong);
}
.search-clear {
  border: none;
  background: var(--bg-hover);
  color: var(--text-1);
  width: 22px;
  height: 22px;
  border-radius: 50%;
  font-size: 11px;
  cursor: pointer;
  flex-shrink: 0;
}
.search-clear:hover {
  background: var(--bg-hover-strong);
}
.search-clear:focus-visible,
.source-seg button:focus-visible,
.type-seg button:focus-visible,
.del-btn:focus-visible {
  outline: 2px solid var(--accent-strong);
  outline-offset: 1px;
}

/* 来源筛选：iOS 分段控件风格（底槽 + 当前项白底） */
.source-seg,
.type-seg {
  display: inline-flex;
  align-items: center;
  padding: 2px;
  border-radius: 9px;
  background: var(--bg-field);
  flex-shrink: 0;
}
.source-seg button,
.type-seg button {
  border: none;
  background: transparent;
  color: var(--text-2);
  font: inherit;
  font-size: 12px;
  height: 24px;
  padding: 0 10px;
  border-radius: 7px;
  cursor: pointer;
  transition:
    background 0.15s,
    color 0.15s,
    box-shadow 0.15s;
  white-space: nowrap;
}
.source-seg button:hover:not(.on),
.type-seg button:hover:not(.on) {
  color: var(--text-1);
}
.source-seg button.on,
.type-seg button.on {
  background: var(--bg-panel);
  color: var(--text-1);
  font-weight: 600;
  box-shadow: 0 1px 3px color-mix(in srgb, var(--text-1) 12%, transparent);
}

/* 类型组与来源组之间留一道小间距：视觉上是两个独立维度，不是一个五选一 */
.type-seg {
  margin-left: 2px;
}

/* 搜索态行内反馈（不新增行，位于搜索栏行内） */
.search-hint {
  font-size: 12px;
  color: var(--text-2);
  white-space: nowrap;
  flex-shrink: 0;
}
.search-spinner {
  width: 14px;
  height: 14px;
  border: 2px solid var(--border);
  border-top-color: var(--accent-strong);
  border-radius: 50%;
  animation: search-spin 0.7s linear infinite;
  flex-shrink: 0;
}
@keyframes search-spin {
  to {
    transform: rotate(360deg);
  }
}

/* F-05 搜索失败态：错误色 + 内联重试按钮（墙区中央空态） */
.search-retry {
  margin-left: 8px;
  height: 24px;
  font-size: 11px;
}

.scroller {
  flex: 1;
  min-height: 0;
}

/* 墙区容器（相对定位，供空态/错误态覆盖层定位） */
.grid-wrap {
  position: relative;
  flex: 1;
  min-height: 0;
}
/* 搜索态中央状态层：不拦截照片墙滚动，仅内部卡片可交互（重试按钮） */
.search-state {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  pointer-events: none;
}
.search-state-box {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 12px 20px;
  border-radius: 10px;
  background: var(--bg-field);
  color: var(--text-2);
  font-size: 13px;
  box-shadow: 0 2px 10px color-mix(in srgb, var(--text-1) 8%, transparent);
  pointer-events: auto;
}

/* 筛选空态：与搜索空态刻意不同 —— 没有卡片、没有按钮、没有阴影。
   筛选只是用户自己点出来的一个视角，不是「出错」，不该用一块浮起来的卡片
   打断整面墙。两行淡字浮在背景上，扫一眼就懂，也不会误以为照片丢了。 */
.filter-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  text-align: center;
  pointer-events: none;
  user-select: none;
}
.filter-empty-main {
  color: var(--text-3);
  font-size: 14px;
  letter-spacing: 0.2px;
}
.filter-empty-sub {
  color: var(--text-3);
  font-size: 12px;
  opacity: 0.65;
}

/* 删除按钮（搜索栏行右侧）：无选中灰禁，选中后图标+底亮蓝（iCloud 风格） */
.del-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--text-2);
  cursor: pointer;
  transition:
    background 0.15s,
    color 0.15s,
    transform 0.15s;
  margin-left: auto;
}
.del-btn:hover:not(:disabled) {
  background: var(--bg-field-hover);
}
.del-btn:not(:disabled) {
  color: var(--accent-strong);
  background: color-mix(in srgb, var(--accent-strong) 12%, transparent);
}
.del-btn:disabled {
  opacity: 0.35;
  cursor: default;
}
.sel-count {
  font-size: 12px;
  font-weight: 600;
  color: var(--accent-strong);
  margin-left: auto;
  white-space: nowrap;
}
@media (prefers-reduced-motion: reduce) {
  .search-spinner {
    animation: none;
  }
  .search-input,
  .source-seg button,
  .type-seg button,
  .del-btn {
    transition: none;
  }
}
</style>
