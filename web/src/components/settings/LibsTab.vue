<script setup lang="ts">
/**
 * 设置中心 · 照片库管理页（设计稿 ④ 第一个导航页，默认页）
 *
 * 每库一张卡片：库名 /「当前」/ 链接状态 / 账号·目录·缓存·会话 / 切换、重新链接、
 * 删除 / 同步四态按钮（与主界面共享全局单任务状态）/ 一张折叠面板
 * （iCloud 同步设置，含同步/导入期间自动增量登记说明）/ icloudpd 运行日志。
 *
 * 2026-12-18 瘦身：原「高级 / 性能」折叠面板并入同步设置——它只在搬运照片时生效，
 * 和增量参数是同一件事的两面；原「详情大图缓存」面板迁到独立的「详情大图缓存」导航页，
 * 因为用户要的是「一眼看到所有库占多少」而不是逐库展开一次。
 *
 * 从 SettingsView 拆出的边界：
 * - 父级持有库列表本身（对齐检查页与空间释放页也要用「当前是哪个库」），
 *   这里通过 `v-model:libraries` 读写同一份，不走第二条数据通道；
 * - 「列表该不该重拉」的判断留在父级（任务签名 / 认证纪元），这里只在切库后
 *   请父级重拉一次并自己负责重排动画与滚动定位；
 * - 删除、切库、新建、去认证都是**对外事件**，真正动手的责任在 App
 *   （设置页卸载/重挂不该影响照片墙）。
 *
 * 多库约束：icloudpd 同步全局单任务——某库执行时其他库点「执行」→ 后端 409 → 提示等待已有
 * 任务完成（不排队）；态（disabled），全局任务释放后自动恢复。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { deleteLibrary } from '../../api/client'
import { selectedLibraryId, setSelectedLibrary } from '../../stores/librarySelection'
import { useTaskStore } from '../../stores/tasks'
import { useSuspectedDuplicates } from '../../composables/useSuspectedDuplicates'
import type { DuplicateCountSummary, LibraryInfo, LibraryTaskSummary } from '../../types'
import ImportDialog from '../ImportDialog.vue'
import DuplicateReviewDialog from './DuplicateReviewDialog.vue'
import LibraryCard from './library/LibraryCard.vue'
import DeleteLibraryDialog from './library/DeleteLibraryDialog.vue'

/**
 * 任务状态（同步进度、全局是否忙碌）统一从 tasks store 读 ——
 * 以前靠 App 用 props 传 stats 下来，不仅多一条数据通道，
 * 同步状态还只有 5 秒轮询粒度；现在订阅 store 即可拿到 1.5 秒的活跃频率。
 */
const tasks = useTaskStore()
const stats = computed(() => tasks.stats)

/** 库列表（与父级共用同一份 ref） */
const libraries = defineModel<LibraryInfo[]>('libraries', { required: true })

/** 指定库当前后台任务摘要；非当前库也要从 /api/stats 的全库摘要里读取 */
function libraryTaskOf(libId: number): LibraryTaskSummary | null {
  return stats.value?.libraryTasks?.[libId] ?? null
}

const props = withDefaults(
  defineProps<{
    /** 父级正在拉库列表（首次为空时显示「正在读取照片库…」） */
    loading?: boolean
    /**
     * App 发来的「打开该库的导入弹窗」请求（顶栏/浮层点「查看导入详情」）。
     *
     * 为什么用对象而不是 libId：同一个库连点两次时 id 不变，watch 不会触发；
     * 每次都是新对象（带自增 seq）则天然可靠。App 关闭设置页时会把请求清空，
     * 否则下次手动打开设置页（组件重新挂载 + watch immediate）会莫名其妙弹出导入窗。
     */
    importRequest?: { libId: number; seq: number } | null
    /** 请父级重拉库列表（切库成功后用；父级是列表的唯一写入者） */
    reload: () => Promise<void>
    /** 取设置面板的滚动容器：切库后卡片被重排到顶部，必须把它带回视野，否则动画发生在视口外 */
    getPanelEl: () => HTMLElement | null
  }>(),
  {
    loading: false,
    importRequest: null,
  },
)

const emit = defineEmits<{
  'open-auth': [lib: { id: number; name: string; account: string | null }]
  'new-library': []
  'library-deleted': [payload: { id: number; wasSelected: boolean }]
  /**
   * 已切到另一个库：由 App 完成视图重建（photos 墙/搜索/选中/任务快照），本页不自己刷新。
   * 设置页只是「发起点」，重建责任必须留在 App——设置页卸载/重挂时不该影响照片墙。
   */
  'library-switched': [payload: { id: number; name: string }]
}>()

/**
 * 渲染顺序：当前库恒排第一。
 *
 * 高亮只解决「看到之后好不好认」，没解决「还得先滚到它」。库一多（3 个以上）当前库
 * 就落到折叠线以外，用户仍然要先滚一遍再找——这正是「每次都得找那个当前标签」的根因。
 * 置顶的副作用是切库瞬间卡片会跳到顶部：这里当成正向反馈，「它跑上来了 = 切成功了」。
 */
function isSelected(lib: LibraryInfo): boolean {
  return lib.id === selectedLibraryId.value
}

const orderedLibraries = computed(() => {
  const current = libraries.value.filter((l) => l.id === selectedLibraryId.value)
  if (current.length === 0) return libraries.value
  return [...current, ...libraries.value.filter((l) => l.id !== selectedLibraryId.value)]
})
/** 每库已选待执行：{ [libId]: 'full'|'inc' } */
const pick = ref<Record<number, 'full' | 'inc' | null>>({})
/** 展开「iCloud 同步设置」的库 id（点击库卡片的配置下拉展开/收起） */
const configOpen = ref<number | null>(null)
/** 展开「运行日志」的库 id（点击折叠展开/收起） */
const logOpen = ref<number | null>(null)
/** icloudpd 原始输出日志行（全局单任务，仅当 stats.sync.libraryId 匹配该库时展示） */
const syncLogLines = computed(() => stats.value?.sync.log ?? [])
const syncError = ref('')
/** 删除确认弹窗（仅本地删除；复选框决定是否连同本地照片副本一起删） */
const deleteTarget = ref<LibraryInfo | null>(null)
const deleting = ref(false)
const deleteError = ref('')

/** 正在切换的库 id（「切换照片库」按钮的 loading 态，兼防连点） */
const switchingId = ref<number | null>(null)
/** 最近一次切换失败的库 id（把 409 文案挂到该库卡片下） */
const switchFailId = ref<number | null>(null)

/**
 * 刚切换成功的库 id（1.4 秒后自动清空），只用于给那张卡片补一次高亮脉冲。
 *
 * 为什么需要它：切库成功后本页做的其实是「重拉列表 → 胶囊换字 + 提示条换按钮行」，
 * 两个变化都发生在文字层。而当前库恒排第一，卡片是瞬移的——没有位移参照，
 * 用户会以为没点动（2026-11-04 实测反馈：「差点以为没切换过去」）。
 * 主反馈交给 TransitionGroup 的 move 位移，这个状态负责第二层：视线停在哪都能看到一圈扩散。
 */
const justSwitchedId = ref<number | null>(null)
let pulseTimer: number | undefined

/** 待导入的照片库（打开 ImportDialog；null=关闭） */
const importTarget = ref<LibraryInfo | null>(null)

function toggleConfig(lib: LibraryInfo): void {
  configOpen.value = configOpen.value === lib.id ? null : lib.id
}

/** 子组件保存同步设置成功：回写本地库列表（唯一数据源仍在父级） */
function onConfigSaved(payload: { id: number; untilFound: number; recentLimit: number }): void {
  const idx = libraries.value.findIndex((l) => l.id === payload.id)
  if (idx >= 0) {
    libraries.value[idx] = {
      ...libraries.value[idx],
      untilFound: payload.untilFound,
      recentLimit: payload.recentLimit,
    }
  }
}

function onConfigError(message: string): void {
  syncError.value = message
}

function openDelete(lib: LibraryInfo): void {
  deleteTarget.value = lib
  deleteError.value = ''
}

async function confirmDelete(removePhotos: boolean): Promise<void> {
  const lib = deleteTarget.value
  if (!lib || deleting.value) return
  deleting.value = true
  deleteError.value = ''
  try {
    const wasSelected = isSelected(lib)
    /**
     * 二次确认已经在弹窗里点过了，所以这里直接把 `confirmImportLoss` 置 true。
     *
     * 为什么不「先不带、等 409 再重发」：那会让用户点一次按钮却什么都没发生，
     * 然后凭空冒出一条错误——他刚刚已经在红字下面确认过了。
     * 后端那道 409 是给「脚本/改坏了的前端」兜底的，不是正常路径的必经环节。
     */
    await deleteLibrary(lib.id, removePhotos, removePhotos)
    // 仅从前端列表移除并通知 App：删的是当前选中库时由 App 切到剩余第一个库（不再整页刷新）
    libraries.value = libraries.value.filter((l) => l.id !== lib.id)
    deleteTarget.value = null
    deleteError.value = ''
    deleting.value = false
    emit('library-deleted', { id: lib.id, wasSelected })
  } catch (err) {
    deleteError.value = err instanceof Error ? err.message : String(err)
    deleting.value = false
  }
}

function pickSync(libId: number, kind: 'full' | 'inc'): void {
  pick.value = { ...pick.value, [libId]: kind }
  syncError.value = ''
}

async function resumeSync(libId: number): Promise<void> {
  syncError.value = ''
  try {
    await tasks.startSync(libId, 'full')
    pick.value = { ...pick.value, [libId]: null }
  } catch (err) {
    syncError.value = err instanceof Error ? err.message : String(err)
  }
}

async function runSync(libId: number): Promise<void> {
  const kind = pick.value[libId]
  if (!kind) return
  syncError.value = ''
  try {
    // 后端返回的就是「已开始」的状态，store 直接写回快照 →
    // 按钮这一刻就进「取消」态，不再需要「启动中…」占位
    await tasks.startSync(libId, kind)
    pick.value = { ...pick.value, [libId]: null }
  } catch (err) {
    // 失败（全局已有 icloudpd 任务占用 / 非激活库等）：保留已选操作并提示，用户可稍后重试
    syncError.value = err instanceof Error ? err.message : String(err)
  }
}

/**
 * 切换照片库（只切换，不启动同步）。
 *
 * 与顶栏下拉的 pickLibrary 同一语义：后端热切换（停旧 watcher → 清缩略图队列 → 关旧 DB → 覆写 config
 * → 重开 DB → 扫新库 → 启 watcher）。
 *
 * 成功后**不再 location.reload()**：以前刷新会把设置页一起关掉，用户切完库就被弹回照片墙，
 * 想接着调另一张卡的配置得重新点进来。现在只通知 App 做视图重建（见 applyLibrarySwitch），
 * 本页自己把库列表重拉一遍，并给重排补上位移 + 一次性高亮（见 justSwitchedId 的注释）。
 *
 * 之所以单独给一个按钮：有时用户只想切过去看看，并不想拉取；同步中/扫描中后端会 409，
 * 文案挂在对应卡片下。
 */
async function switchTo(lib: LibraryInfo): Promise<void> {
  if (switchingId.value != null) return
  // 多库运行时切库是纯前端视图切换：立刻生效，不被同步/扫描阻塞，也不请求后端
  switchingId.value = lib.id
  switchFailId.value = null
  syncError.value = ''
  setSelectedLibrary(lib.id)
  emit('library-switched', { id: lib.id, name: lib.name })
  await props.reload()
  // 列表已按「当前库置顶」重排完，再决定「看不看得见这次重排」：
  // 用户很可能是在第 3 张卡上点的切换，卡片滑到顶部却在视口外——动画白做
  await nextTick()
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches
  props.getPanelEl()?.scrollTo({ top: 0, behavior: reduceMotion ? 'auto' : 'smooth' })
  // 脉冲与位移并行：位移说明「它上来了」，脉冲说明「就是这一张」
  window.clearTimeout(pulseTimer)
  justSwitchedId.value = lib.id
  pulseTimer = window.setTimeout(() => {
    justSwitchedId.value = null
  }, 1400)
  switchingId.value = null
}

/**
 * 打开「导入本地照片目录」弹窗。
 * 导入只允许对当前激活库执行（后端 runScan 只能扫激活库）。非激活库的按钮已禁用，
 * 这里保留守卫防止其他入口误调。
 */
function openImport(lib: LibraryInfo): void {
  if (!isSelected(lib)) return
  importTarget.value = lib
}

/**
 * 待打开的导入请求（顶栏点「查看导入详情」时 App 会先打开本页）。
 * 库列表是异步拉的，这一刻 libraries 可能还是空数组——先记下来，加载完再开。
 * 不是激活库就继续等（导入只允许对激活库执行，App 传来的库里也只有激活库）。
 */
const pendingImportLibId = ref<number | null>(null)

function tryOpenPendingImport(): void {
  const id = pendingImportLibId.value
  if (id == null) return
  const lib = libraries.value.find((l) => l.id === id)
  if (!lib || !isSelected(lib)) return
  pendingImportLibId.value = null
  importTarget.value = lib
}

watch(
  () => props.importRequest,
  (req) => {
    if (!req) return
    pendingImportLibId.value = req.libId
    tryOpenPendingImport()
  },
  { immediate: true },
)

watch(libraries, tryOpenPendingImport)

/** 刚复制了哪个字段（`libId:root|cache|cookie`），用于按钮上「已复制」的短暂反馈 */
const copiedKey = ref('')

/**
 * 复制库相关路径到剪贴板（目录 / 缓存 / 会话）。
 *
 * 只做「复制」不提供「在资源管理器中打开」：后端可能就是另一台机器（上传导入正是这个场景），
 * 在服务端点开只会在那台机器上弹窗，本机用户看不到，反而误导。复制后粘到地址栏最稳。
 * localhost 属于安全上下文可用 clipboard API；局域网 IP 访问时退回 execCommand。
 */
async function copyPath(lib: LibraryInfo, field: 'root' | 'cache' | 'cookie'): Promise<void> {
  const text = field === 'root' ? lib.libraryRoot : field === 'cache' ? lib.cacheDir : lib.cookieDir
  if (!text) return
  const key = `${lib.id}:${field}`
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text)
    } else {
      const ta = document.createElement('textarea')
      ta.value = text
      ta.style.position = 'fixed'
      ta.style.opacity = '0'
      document.body.appendChild(ta)
      ta.select()
      document.execCommand('copy')
      document.body.removeChild(ta)
    }
    copiedKey.value = key
    window.setTimeout(() => {
      if (copiedKey.value === key) copiedKey.value = ''
    }, 1600)
  } catch {
    // 复制失败不阻断：路径文本本身可手动选中
  }
}

/* 详情大图缓存的统计 / 保留期 / 清理已迁到独立导航页 `DetailCacheTab.vue`
   （2026-12-18）：它虽按库分目录，但用户的操作是「一眼看所有库占了多少、一起治理」，
   逐库展开一次既慢又容易漏。后端接口与 libraries.detail_cache_days 完全不变。 */

async function cancelSyncRun(libId: number): Promise<void> {
  syncError.value = ''
  try {
    // 取消是同步生效的（后端写完 cancelled 才返回），store 写回后按钮立刻回空闲
    await tasks.cancelSync(libId)
  } catch (err) {
    syncError.value = err instanceof Error ? err.message : String(err)
  }
}

/**
 * 「更多」菜单：同时只允许一个库展开。
 *
 * 目的是把低频/危险操作（重新登录、删除）从标题行的按钮群里移出去——
 * 之前一行能挤四个按钮（切换 / 刷新链接 / 导入 / 删除），视觉上分不出主次，
 * 删除这种不可逆操作和「导入」并排也容易误点。
 */
const menuLibId = ref<number | null>(null)

function toggleMenu(id: number): void {
  menuLibId.value = menuLibId.value === id ? null : id
}

function closeMenu(): void {
  menuLibId.value = null
}

/*
 * 菜单里两个「两步」动作必须是具名函数，不能内联两句：
 * Prettier 在 `semi: false` 下会把内联多语句拆成多行并丢掉分号，
 * Vue 模板随即编译失败（vite build 报错，vue-tsc 却查不出来）。
 */

/** 菜单「绑定 / 刷新 iCloud」：先发事件，再收菜单 */
function authFromMenu(lib: LibraryInfo): void {
  emit('open-auth', { id: lib.id, name: lib.name, account: lib.account })
  closeMenu()
}

/** 菜单「删除…」：打开确认框，再收菜单 */
function deleteFromMenu(lib: LibraryInfo): void {
  openDelete(lib)
  closeMenu()
}

/* ---------------- 疑似重复（3.5-15） ---------------- */

/**
 * 只对**当前库**取一次计数：`/api/duplicates` 走库作用域，非激活库没有「它的重复项」
 * 这个说法（后端写操作也要求先切过去）。没有候选时不渲染那一行 —— 空入口是噪音。
 */
/**
 * 只对**当前库**取计数：与顶栏共用 `useSuspectedDuplicates`（Pinia 单例状态），
 * 走轻量 `/api/duplicates/counts`，不再自己拉全量列表或在扫描后重复请求。
 * 换库清零、dataVersion 变化重取都由共享 store 的 watcher 统一处理。
 */
const dupOpen = ref(false)
const {
  count: dupCount,
  handled: dupHandled,
  ensureLoaded: ensureDuplicateCount,
  applyCounts: applyDuplicateCounts,
} = useSuspectedDuplicates()
const dupTotal = computed(() => dupCount.value + dupHandled.value)

function onDuplicatesChanged(counts: DuplicateCountSummary): void {
  applyDuplicateCounts(counts)
}

onMounted(() => {
  window.addEventListener('click', closeMenu)
  ensureDuplicateCount()
})
onBeforeUnmount(() => {
  window.clearTimeout(pulseTimer)
  window.removeEventListener('click', closeMenu)
})
</script>

<template>
  <div class="settings-title">照片库管理</div>
  <div class="settings-sub">每库独立照片目录、缩略图缓存、数据库与会话</div>

  <p v-if="props.loading && libraries.length === 0" class="settings-empty">正在读取照片库…</p>
  <p v-else-if="libraries.length === 0" class="settings-empty">
    还没有照片库。
    <button class="settings-link" type="button" @click="emit('new-library')">新建照片库</button>
  </p>

  <TransitionGroup name="lib-list" tag="div" class="lib-list">
    <LibraryCard
      v-for="lib in orderedLibraries"
      :key="lib.id"
      :lib="lib"
      :selected="isSelected(lib)"
      :swapped="justSwitchedId === lib.id"
      :stats="stats"
      :library-task="libraryTaskOf(lib.id)"
      :pick="pick[lib.id] ?? null"
      :switching="switchingId === lib.id"
      :switch-failure="switchFailId === lib.id ? syncError : ''"
      :sync-error="syncError"
      :menu-open="menuLibId === lib.id"
      :config-open="configOpen === lib.id"
      :log-open="logOpen === lib.id"
      :sync-log-lines="syncLogLines"
      :copied-key="copiedKey"
      :dup-total="dupTotal"
      :dup-count="dupCount"
      :dup-handled="dupHandled"
      @toggle-menu="toggleMenu(lib.id)"
      @open-auth="authFromMenu(lib)"
      @delete="deleteFromMenu(lib)"
      @toggle-config="toggleConfig(lib)"
      @toggle-log="logOpen = logOpen === lib.id ? null : lib.id"
      @config-saved="onConfigSaved"
      @error="onConfigError"
      @copy="(field) => copyPath(lib, field)"
      @open-import="openImport(lib)"
      @pick-sync="(k) => pickSync(lib.id, k)"
      @run-sync="runSync(lib.id)"
      @cancel-sync="cancelSyncRun(lib.id)"
      @resume-sync="resumeSync(lib.id)"
      @switch="switchTo(lib)"
      @open-duplicates="dupOpen = true"
    />
  </TransitionGroup>

  <button class="add-lib-btn" type="button" @click="emit('new-library')">
    <span>+</span> 添加照片库
    <small>新建后可从 iCloud 拉取，或导入本地照片目录</small>
  </button>

  <!-- 删除确认弹窗（仅本地；复选框决定是否连同照片根删除）
       文案按来源分开说：icloud 有云端原件，import 没有。 -->
  <DeleteLibraryDialog
    v-if="deleteTarget"
    :lib="deleteTarget"
    :deleting="deleting"
    :error="deleteError"
    @close="deleteTarget = null"
    @confirm="confirmDelete"
  />

  <DuplicateReviewDialog v-if="dupOpen" @close="dupOpen = false" @changed="onDuplicatesChanged" />

  <!-- 导入本地照片目录弹窗（本机迁移 / 上传） -->
  <ImportDialog
    v-if="importTarget"
    :library-id="importTarget.id"
    :library-name="importTarget.name"
    @close="importTarget = null"
  />
</template>

<style scoped>
.settings-title {
  font-size: 15px;
  font-weight: 700;
}
.settings-sub {
  margin-top: 3px;
  margin-bottom: 14px;
  color: var(--text-2);
  font-size: 12px;
}

.settings-empty {
  color: var(--text-3);
  font-size: 12px;
}
.settings-link {
  padding: 0 2px;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--accent);
  font: inherit;
  font-size: inherit;
  font-weight: 600;
  cursor: pointer;
}
.settings-link:hover {
  color: var(--accent-strong);
}
.settings-link:focus-visible {
  outline: 2px solid var(--accent-strong);
  outline-offset: 2px;
}

/* ── 切库动效 ────────────────────────────────────────────────
 * 只换文字时用户会以为没点动（2026-11-04 反馈）。位移交给 TransitionGroup 的 FLIP：
 * 当前库恒排第一，切库时被切的卡滑到顶部、原当前库下滑——「它跑上来了」本身就是结果。
 * move 只在「位置真的变了」时发生，所以切库后那次签名兜底的二次重拉（数据等价、
 * 顺序不变）不会把动画重播一遍。 */
.lib-list {
  position: relative;
}
.lib-list-move {
  transition: transform 0.34s cubic-bezier(0.22, 0.61, 0.36, 1);
}
/* 新建 / 删除库：淡入淡出。leave 期必须脱离文档流，否则它一消失，后面的卡片会瞬间
   弹上来和 move 的位移叠成两次跳动；left/right 撑满是为了让淡出中的卡片不变窄 */
.lib-list-enter-active,
.lib-list-leave-active {
  transition: opacity 0.18s ease;
}
.lib-list-leave-active {
  position: absolute;
  left: 0;
  right: 0;
}
.lib-list-enter-from,
.lib-list-leave-to {
  opacity: 0;
}

.add-lib-btn {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 13px 15px;
  border: 1px dashed var(--border-card);
  border-radius: 10px;
  background: transparent;
  color: var(--accent-ink);
  font: inherit;
  font-size: 12.5px;
  cursor: pointer;
}
.add-lib-btn:hover {
  border-color: var(--accent-line);
  background: var(--accent-soft);
}
.add-lib-btn:focus-visible {
  outline: 2px solid var(--accent-strong);
  outline-offset: 2px;
}
.add-lib-btn span {
  font-weight: 700;
}
.add-lib-btn small {
  color: var(--text-3);
  font-size: 11px;
  font-weight: 400;
}

@media (prefers-reduced-motion: reduce) {
  /* 切库动效同样遵守系统设置：位移与脉冲全关，滚动改瞬时（switchTo 里按同一媒体查询决定） */
  .lib-list-move,
  .lib-list-enter-active,
  .lib-list-leave-active {
    transition: none;
  }
}
@media (max-width: 640px) {
  .add-lib-btn {
    flex-wrap: wrap;
    gap: 4px 8px;
  }
}
</style>
