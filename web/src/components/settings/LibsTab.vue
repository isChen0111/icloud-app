<script setup lang="ts">
/**
 * 设置中心 · 照片库管理页（设计稿 ④ 第一个导航页，默认页）
 *
 * 每库一张卡片：库名 /「当前」/ 链接状态 / 账号·目录·缓存·会话 / 切换、重新链接、
 * 删除 / 同步四态按钮（与主界面共享全局单任务状态）/ 两张折叠面板
 * （iCloud 同步设置、详情大图缓存）/ icloudpd 运行日志。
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
import {
  deleteLibrary,
  updateLibraryConfig,
  fetchDetailCacheStats,
  cleanupDetailCache,
  fetchDuplicates,
} from '../../api/client'
import { selectedLibraryId, setSelectedLibrary } from '../../stores/librarySelection'
import { formatBytes } from '../../utils/format'
import { deleteDialogCopy } from '../../utils/deleteDialogCopy'
/** 弹窗未打开时的占位来源计数（避免 computed 里反复写 {photos:0,videos:0}） */
const EMPTY_SOURCE = { photos: 0, videos: 0 }
import {
  canSync,
  libAuthAction,
  libAuthHint,
  libAuthLabel,
  libAuthState,
  libAuthTone,
} from '../../utils/libAuth'
import { useTaskStore } from '../../stores/tasks'
import type { LibraryInfo, SourceCounts } from '../../types'
import SyncButton from '../SyncButton.vue'
import ImportDialog from '../ImportDialog.vue'
import DuplicateReviewDialog from './DuplicateReviewDialog.vue'
import ModalShell from '../base/ModalShell.vue'
import ErrorBox from '../base/ErrorBox.vue'
import { Z } from '../../utils/layers'

/**
 * 任务状态（同步进度、全局是否忙碌）统一从 tasks store 读 ——
 * 以前靠 App 用 props 传 stats 下来，不仅多一条数据通道，
 * 同步状态还只有 5 秒轮询粒度；现在订阅 store 即可拿到 1.5 秒的活跃频率。
 */
const tasks = useTaskStore()
const stats = computed(() => tasks.stats)

/** 库列表（与父级共用同一份 ref） */
const libraries = defineModel<LibraryInfo[]>('libraries', { required: true })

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
/** 「同时删除本地照片副本」默认不勾选（R-21：安全默认值，每次打开弹窗重置） */
const removePhotos = ref(false)
/** 勾选删照片后的二次确认：第一次点「删除」只做武装，第二次才真正执行 */
const photoConfirmArmed = ref(false)
const deleting = ref(false)
const deleteError = ref('')

/**
 * 删库弹窗的文案（按来源分述）。
 *
 * 判断逻辑抽在 `utils/deleteDialogCopy.ts` 里并有单测：它是用户做决定的唯一依据，
 * 不能只是模板里几个三元表达式。见该文件的注释——老文案对导入库说了假话。
 */
const deleteCopy = computed(() =>
  deleteDialogCopy(deleteTarget.value?.imported ?? EMPTY_SOURCE, deleteTarget.value?.icloud ?? EMPTY_SOURCE, {
    removePhotos: removePhotos.value,
    armed: photoConfirmArmed.value,
    deleting: deleting.value,
  }),
)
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

/** 配置区草稿（每库一份）：展开配置时初始化，保存成功后回写 libraries */
type ConfigDraft = { untilFound: number; recentLimit: number; saving: boolean; saved: boolean }
const drafts = ref<Record<number, ConfigDraft>>({})

function openConfig(lib: LibraryInfo): void {
  configOpen.value = configOpen.value === lib.id ? null : lib.id
  if (configOpen.value === lib.id && !drafts.value[lib.id]) {
    drafts.value[lib.id] = {
      untilFound: lib.untilFound ?? 20,
      recentLimit: lib.recentLimit ?? 0,
      saving: false,
      saved: false,
    }
  }
}

async function saveConfig(lib: LibraryInfo): Promise<void> {
  const d = drafts.value[lib.id]
  if (!d || d.saving) return
  const untilFound = Math.max(1, Math.floor(Number(d.untilFound) || 20))
  const recentLimit = Math.max(0, Math.floor(Number(d.recentLimit) || 0))
  d.saving = true
  d.saved = false
  try {
    await updateLibraryConfig(lib.id, { untilFound, recentLimit })
    d.saving = false
    d.saved = true
    // 回写本地列表
    const idx = libraries.value.findIndex((l) => l.id === lib.id)
    if (idx >= 0) {
      libraries.value[idx] = { ...libraries.value[idx], untilFound, recentLimit }
    }
    window.setTimeout(() => {
      d.saved = false
    }, 1500)
  } catch (err) {
    d.saving = false
    syncError.value = err instanceof Error ? err.message : String(err)
  }
}

/** 高级 / 性能面板（每库独立展开；目前只有搬运期间暂停 watcher 一项） */
const advancedOpen = ref<number | null>(null)
const advancedSaving = ref<number | null>(null)
const advancedMsg = ref<Record<number, string>>({})

function toggleAdvanced(lib: LibraryInfo): void {
  advancedOpen.value = advancedOpen.value === lib.id ? null : lib.id
}

async function savePauseWatcher(lib: LibraryInfo, next: boolean): Promise<void> {
  if (advancedSaving.value !== null) return
  advancedSaving.value = lib.id
  advancedMsg.value = { ...advancedMsg.value, [lib.id]: '' }
  try {
    await updateLibraryConfig(lib.id, { pauseWatcherDuringTransfer: next })
    const idx = libraries.value.findIndex((l) => l.id === lib.id)
    if (idx >= 0) {
      libraries.value[idx] = { ...libraries.value[idx], pauseWatcherDuringTransfer: next }
    }
    advancedMsg.value = {
      ...advancedMsg.value,
      [lib.id]: next ? '已保存：搬运期间暂停监听，并定时刷新预览' : '已保存：搬运期间保留实时监听',
    }
  } catch (err) {
    advancedMsg.value = { ...advancedMsg.value, [lib.id]: err instanceof Error ? err.message : String(err) }
  } finally {
    advancedSaving.value = null
  }
}

function openDelete(lib: LibraryInfo): void {
  deleteTarget.value = lib
  // 安全默认值（R-21）：每次打开都从「不删照片副本」开始，删整库原片必须手动勾选 + 二次确认
  removePhotos.value = false
  photoConfirmArmed.value = false
  deleteError.value = ''
}

async function confirmDelete(): Promise<void> {
  const lib = deleteTarget.value
  if (!lib || deleting.value) return
  // 勾选了「同时删除照片副本」→ 第一次点击只是二次确认（防一次误点递归删掉整库原片）
  if (removePhotos.value && !photoConfirmArmed.value) {
    photoConfirmArmed.value = true
    return
  }
  deleting.value = true
  deleteError.value = ''
  try {
    const wasSelected = isSelected(lib)
    /**
     * 二次确认已经点过了，所以这里直接把 `confirmImportLoss` 置 true。
     *
     * 为什么不「先不带、等 409 再重发」：那会让用户点一次按钮却什么都没发生，
     * 然后凭空冒出一条错误——他刚刚已经在红字下面确认过了。
     * 后端那道 409 是给「脚本/改坏了的前端」兜底的，不是正常路径的必经环节。
     */
    await deleteLibrary(lib.id, removePhotos.value, removePhotos.value)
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

/** 全局同步任务是否忙碌（主界面与设置中心共享同一份任务快照） */
function globalBusy(): boolean {
  return tasks.syncBusy
}
/** 某库自己是否正在执行任务 */
function thisLibBusy(id: number): boolean {
  return globalBusy() && stats.value?.sync.libraryId === id
}
function otherBusy(_id: number): boolean {
  // 多库运行时每个库可以独立同步（stats 只展示当前选中库），不存在「其他库占用导致本库不能同步」
  return false
}
/** 本库的 iCloud 链接状态（四态；判断统一走 utils/libAuth，见那里的注释） */
function authState(lib: LibraryInfo): ReturnType<typeof libAuthState> {
  return libAuthState(lib)
}
/** 本库能否发起同步：纯本地 / 待完成登录 / 会话过期一律前端锁死（后端也会 409，但没必要让用户白点） */
function authLocked(lib: LibraryInfo): boolean {
  return !canSync(authState(lib))
}
function authLockHint(lib: LibraryInfo): string {
  return libAuthHint(authState(lib))
}
/** 状态行颜色：蓝=进行中 黄=等待 绿=完成 红=失败 */
function syncStatusClass(status?: string): string {
  if (status === 'running') return 'info'
  if (status === 'waiting_retry') return 'warn'
  if (status === 'done') return 'ok'
  if (status === 'error') return 'err'
  return ''
}

function pickSync(libId: number, kind: 'full' | 'inc'): void {
  pick.value = { ...pick.value, [libId]: kind }
  syncError.value = ''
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

/**
 * 「导入照片」按钮的文案：该库正在导入时直接显示进度。
 *
 * 这是关掉导入弹窗后最容易被发现的落点——用户到设置页想再导入一次，看到按钮上写着
 * 「导入中 37%」就知道任务还在跑，点一下即可回到进度视图（弹窗会自己识别进行中）。
 */
function importButtonText(lib: LibraryInfo): string {
  const i = stats.value?.import
  if (!i || i.libraryId !== lib.id) return '导入照片'
  const busy = i.status === 'running' || (i.status === 'cancelled' && i.finishedAt == null)
  if (!busy) return '导入照片'
  if (i.phase === 'scanning') return '正在入库…'
  if (i.totalFiles > 0) {
    return `导入中 ${Math.min(100, Math.floor((i.processedFiles / i.totalFiles) * 100))}%`
  }
  return '导入中…'
}

/**
 * 千分位格式化：一万多张照片写成 12190 很难一眼读出量级，分隔后是「12,190」。
 * 顶栏统计（App.vue）早就在用同一套格式，设置页跟上，两处数字看起来才是一家人。
 */
const numberFormat = new Intl.NumberFormat('zh-CN')
function fmt(n: number): string {
  return numberFormat.format(n)
}

/** 「N 项 · N 张照片 · N 个视频」——来源两行共用；总量行拆成主副两段，见模板 */
function countText(c: SourceCounts): string {
  return `${fmt(c.photos + c.videos)} 项 · ${fmt(c.photos)} 张照片 · ${fmt(c.videos)} 个视频`
}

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

/**
 * iCloud 同步设置摘要（折叠状态下也显示）：把两个最常调、也最容易忘的参数摆在明面上。
 * - 连续命中数：只作用于增量同步（--until-found），是「停」的条件而不是数量；
 * - 下载限量：--recent，全量与增量都会追加，0 = 全部。
 */
function configBrief(lib: LibraryInfo): string {
  const untilFound = lib.untilFound ?? 20
  const recentLimit = lib.recentLimit ?? 0
  return `增量：命中 ${untilFound} 个即停 · 下载：${recentLimit > 0 ? `最近 ${recentLimit} 张` : '全部'}`
}

/** 摘要行的完整解释（hover 提示），把「作用范围」也讲清楚 */
function configBriefTitle(lib: LibraryInfo): string {
  const untilFound = lib.untilFound ?? 20
  const recentLimit = lib.recentLimit ?? 0
  const limitText = recentLimit > 0 ? `只处理最近 ${recentLimit} 张` : '全部（不限数量）'
  return `增量同步：往回扫描时连续遇到 ${untilFound} 个本地已存在的文件即停止。下载限量：${limitText}，全量与增量同步都生效。`
}

/* ============ 详情大图缓存（库级参数） ============ */

/**
 * 为什么放在库卡片里而不是设置页左侧导航：
 * `thumbs/detail` 就在 `cache/lib<N>/` 下，每个库各一份；它管的是「这个库的本机派生文件
 * 该留多久」，与「iCloud 同步设置」同属单库参数。做成导航项还得挂「· 当前库」chip 并跟着
 * 切库重建，成本更高、也更容易误解成「全局设置」。
 */
const cacheOpen = ref<number | null>(null)
/** 每库的缓存统计（展开时才拉；不展开就不会产生 readdir + 逐张 stat） */
type CacheInfo = { count: number; bytes: number; retainDays: number; loading: boolean; error: string }
const cacheInfo = ref<Record<number, CacheInfo>>({})
/** 保存中的库 id（保留期改动） */
const cacheSaving = ref<number | null>(null)
/** 每库的清理反馈文案 */
const cacheMsg = ref<Record<number, string>>({})

/** 保留期档位：不给任意输入，避免有人填 1 天再抱怨「每次打开详情都要等」 */
const RETAIN_OPTIONS: { days: number; label: string }[] = [
  { days: 30, label: '30 天' },
  { days: 90, label: '90 天' },
  { days: 180, label: '180 天' },
  { days: 365, label: '365 天' },
  { days: 0, label: '永不自动清理' },
]

function retainLabel(days: number): string {
  if (days <= 0) return '永不自动清理'
  return `${days} 天`
}

async function openCachePanel(lib: LibraryInfo): Promise<void> {
  cacheOpen.value = cacheOpen.value === lib.id ? null : lib.id
  if (cacheOpen.value !== lib.id) return
  await loadCacheInfo(lib.id)
}

async function loadCacheInfo(libId: number): Promise<void> {
  const prev = cacheInfo.value[libId]
  cacheInfo.value = {
    ...cacheInfo.value,
    [libId]: {
      count: prev?.count ?? 0,
      bytes: prev?.bytes ?? 0,
      retainDays: prev?.retainDays ?? 0,
      loading: true,
      error: '',
    },
  }
  try {
    // 显式带 libId 走 ?lib= 库上下文：即使设置页里看的是非选中库也能统计它自己的缓存
    const stats = await fetchDetailCacheStats(libId)
    cacheInfo.value = {
      ...cacheInfo.value,
      [libId]: {
        count: stats.count,
        bytes: stats.bytes,
        retainDays: stats.retainDays,
        loading: false,
        error: '',
      },
    }
  } catch (err) {
    cacheInfo.value = {
      ...cacheInfo.value,
      [libId]: {
        count: prev?.count ?? 0,
        bytes: prev?.bytes ?? 0,
        retainDays: prev?.retainDays ?? 0,
        loading: false,
        error: err instanceof Error ? err.message : String(err),
      },
    }
  }
}

async function saveRetainDays(lib: LibraryInfo, days: number): Promise<void> {
  if (cacheSaving.value !== null) return
  cacheSaving.value = lib.id
  cacheMsg.value = { ...cacheMsg.value, [lib.id]: '' }
  try {
    await updateLibraryConfig(lib.id, { detailCacheDays: days })
    const idx = libraries.value.findIndex((l) => l.id === lib.id)
    if (idx >= 0) libraries.value[idx] = { ...libraries.value[idx], detailCacheDays: days }
    const cur = cacheInfo.value[lib.id]
    if (cur) cacheInfo.value = { ...cacheInfo.value, [lib.id]: { ...cur, retainDays: days } }
    cacheMsg.value = { ...cacheMsg.value, [lib.id]: day0Text(days) }
  } catch (err) {
    cacheMsg.value = { ...cacheMsg.value, [lib.id]: err instanceof Error ? err.message : String(err) }
  } finally {
    cacheSaving.value = null
  }
}

function day0Text(days: number): string {
  return days > 0
    ? `已保存：超过 ${days} 天没打开过的会在下次清理时删掉`
    : '已保存：不再自动清理（手动按钮仍可用）'
}

/** 清理：永不自动清理档位时按「全部」处理（后端把窗口收到 1 天） */
async function cleanCache(lib: LibraryInfo): Promise<void> {
  if (cacheSaving.value !== null) return
  const info = cacheInfo.value[lib.id]
  const all = (info?.retainDays ?? lib.detailCacheDays ?? 90) <= 0
  cacheSaving.value = lib.id
  cacheMsg.value = { ...cacheMsg.value, [lib.id]: '' }
  try {
    const res = await cleanupDetailCache({ all }, lib.id)
    cacheInfo.value = {
      ...cacheInfo.value,
      [lib.id]: {
        count: res.after.count,
        bytes: res.after.bytes,
        retainDays: res.after.retainDays,
        loading: false,
        error: '',
      },
    }
    cacheMsg.value = {
      ...cacheMsg.value,
      [lib.id]:
        res.removed > 0
          ? `已清理 ${res.removed} 张，释放 ${formatBytes(res.freedBytes)}`
          : all
            ? '没有可清理的图（今天打开过的会保留）'
            : `没有超过 ${res.retainDays} 天没打开过的图，不需要清理`,
    }
  } catch (err) {
    cacheMsg.value = { ...cacheMsg.value, [lib.id]: err instanceof Error ? err.message : String(err) }
  } finally {
    cacheSaving.value = null
  }
}

/** 折叠态的缓存摘要：没拉过统计就只显示保留期，避免一进页面就扫全目录 */
function cacheBrief(lib: LibraryInfo): string {
  const days = lib.detailCacheDays ?? 90
  const info = cacheInfo.value[lib.id]
  if (info && !info.loading && !info.error) {
    return `${info.count.toLocaleString('zh-CN')} 张 · ${formatBytes(info.bytes)} · 保留 ${retainLabel(days)}`
  }
  return `保留 ${retainLabel(days)}`
}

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
const dupOpen = ref(false)
const dupCount = ref(0)
/** 已处理（隐藏 / 判为不重复）的数量：全处理完入口不能跟着消失，否则撤销无门 */
const dupHandled = ref(0)
const dupTotal = computed(() => dupCount.value + dupHandled.value)

const activeLibraryId = computed(() => selectedLibraryId.value)

async function loadDuplicateCount(): Promise<void> {
  if (activeLibraryId.value === null) {
    dupCount.value = 0
    dupHandled.value = 0
    return
  }
  try {
    const res = await fetchDuplicates(activeLibraryId.value)
    dupCount.value = res.suspectedCount
    dupHandled.value = res.resolvedCount + res.ignoredCount
  } catch {
    // 读不到就当没有：这一行是提示，不该在设置页弹错误条（真出问题在弹窗里会说）
    dupCount.value = 0
    dupHandled.value = 0
  }
}

watch(activeLibraryId, () => {
  dupCount.value = 0
  dupHandled.value = 0
  void loadDuplicateCount()
})

/**
 * 资产数据版本变化：可能带出新的「同一张照片两个路径」（扫描入库/删除/标记），
 * 计数必须重取。只看 dataVersion、不看 scan.status/runId —— 扫描开始或无变化检查
 * 不会让版本变化，避免同一轮扫描前后各请求一次全库重复评审。
 * 300ms 防抖与库列表刷新同源：扫描收尾会连着触发几次状态跳变。
 */
const scanSignature = computed(() => {
  const s = tasks.stats
  if (!s) return ''
  return `${s.dataVersion}`
})
let dupTimer: number | undefined
watch(scanSignature, (next, prev) => {
  // 首次快照不算变化：onMounted 已经主动拉过一次
  if (!next || !prev || next === prev) return
  window.clearTimeout(dupTimer)
  dupTimer = window.setTimeout(() => void loadDuplicateCount(), 300)
})

function onDuplicatesChanged(counts: {
  suspectedCount: number
  resolvedCount: number
  ignoredCount: number
}): void {
  dupCount.value = counts.suspectedCount
  dupHandled.value = counts.resolvedCount + counts.ignoredCount
}

onMounted(() => {
  window.addEventListener('click', closeMenu)
  void loadDuplicateCount()
})
onBeforeUnmount(() => {
  window.clearTimeout(pulseTimer)
  window.clearTimeout(dupTimer)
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
    <article
      v-for="lib in orderedLibraries"
      :key="lib.id"
      class="lib-card"
      :class="{ current: isSelected(lib), swapped: justSwitchedId === lib.id }"
    >
      <div class="lib-card-head">
        <div class="lib-card-title-wrap">
          <strong class="lib-card-name">{{ lib.name }}</strong>
          <!-- 两个状态维度并列：是否当前库 / iCloud 是否已链接。
               两边都有底色，多个库之间扫一眼就能比出差异 -->
          <span class="pill" :class="isSelected(lib) ? 'current' : 'idle'">{{
            isSelected(lib) ? '当前' : '未选中'
          }}</span>
          <span class="pill" :class="libAuthTone(authState(lib))">
            {{ libAuthLabel(authState(lib)) }}
          </span>
        </div>
        <div class="lib-card-actions">
          <!-- 三种「还不能同步」都有入口，但文案不同：纯本地库是「绑定 iCloud」（可稍后），
               未完登录是「继续登录」，过期是「重新登录」。已链接后的低频重登收进「更多」 -->
          <button
            v-if="libAuthAction(authState(lib))"
            class="btn-ghost accent"
            type="button"
            :title="authLockHint(lib)"
            @click="emit('open-auth', { id: lib.id, name: lib.name, account: lib.account })"
          >
            {{ libAuthAction(authState(lib)) }}
          </button>
          <div class="more-wrap">
            <button
              class="btn-ghost more"
              type="button"
              :aria-expanded="menuLibId === lib.id"
              aria-haspopup="menu"
              title="更多操作"
              @click.stop="toggleMenu(lib.id)"
            >
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <circle cx="3.4" cy="8" r="1.5" />
                <circle cx="8" cy="8" r="1.5" />
                <circle cx="12.6" cy="8" r="1.5" />
              </svg>
            </button>
            <div v-if="menuLibId === lib.id" class="more-menu" role="menu">
              <!-- 未链接/过期已经在标题行放了按钮，这里只留「已链接库的重登」入口 -->
              <button
                v-if="authState(lib) === 'authed'"
                type="button"
                role="menuitem"
                @click.stop="authFromMenu(lib)"
              >
                <svg viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M6.2 2.2a5.8 5.8 0 1 0 3.6 10.6" />
                  <path d="M9.6 2.4h4.2v4.2" />
                  <path d="m13.6 2.6-5 5" />
                </svg>
                重新登录 iCloud
              </button>
              <button class="danger" type="button" role="menuitem" @click.stop="deleteFromMenu(lib)">
                <svg viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M2.6 4.2h10.8" />
                  <path d="M6.2 4.2V2.9a.8.8 0 0 1 .8-.8h2a.8.8 0 0 1 .8.8v1.3" />
                  <path d="M4 4.2v8.2a1 1 0 0 0 1 1h6a1 1 0 0 0 1-1V4.2" />
                  <path d="M6.6 6.8v4M9.4 6.8v4" />
                </svg>
                删除照片库
              </button>
            </div>
          </div>
        </div>
      </div>
      <!-- 三行是同一份统计快照的三个切口：总量在上，iCloud / 导入目录在下一档。
           不必担心「总量 ≠ 两来源相加」——后端用一次 GROUP BY 同时算出来，
           口径与主页一致（照片含实况、视频不含实况附件），来不了这种数 -->
      <div class="lib-card-count">
        <span class="count-total">共 {{ fmt(lib.photos + lib.videos) }} 项</span>
        <span class="count-rest">{{ fmt(lib.photos) }} 张照片 · {{ fmt(lib.videos) }} 个视频</span>
      </div>
      <div class="lib-card-breakdown">
        <span class="bd-key">云端目录 <code>icloud/</code></span>
        <span>{{ countText(lib.icloud) }}</span>
        <span class="bd-key">导入目录 <code>import/</code></span>
        <span>{{ countText(lib.imported) }}</span>
      </div>
      <!-- 补绑 iCloud 之后同一张照片会在 icloud/ 与 import/ 各存一份，照片墙显示两遍。
           只在当前库、且真有候选时出现；处理入口在弹窗里逐项确认 -->
      <div v-if="isSelected(lib) && dupTotal > 0" class="lib-card-dup">
        <span class="dup-key">疑似重复</span>
        <span class="dup-desc">
          <template v-if="dupCount > 0"
            >{{ dupCount }} 项可能是同一张照片（云端与导入各一份，文件都还在）</template
          >
          <template v-else>已处理 {{ dupHandled }} 项重复，可随时撤销</template>
        </span>
        <button class="settings-link" type="button" @click="dupOpen = true">
          {{ dupCount > 0 ? '逐项确认' : '查看' }}
        </button>
      </div>
      <div class="lib-card-meta">
        <div class="meta-row">
          <span class="meta-key">账号</span><code>{{ lib.account ?? '—' }}</code>
        </div>
        <!-- 展示这三条路径是为了让用户能翻找、备份（只读用途）。写入必须走导入，
             否则库里会出现任意目录结构、任意 mtime、同名不同内容等无法判定的状态。
             这句话不占一整行，收在「目录」旁的提示图标里 -->
        <div class="meta-row">
          <span class="meta-key">
            目录
            <span class="hint-wrap" tabindex="0" aria-label="目录说明">
              <svg class="hint-ico" viewBox="0 0 16 16" aria-hidden="true">
                <circle cx="8" cy="8" r="6.4" />
                <path d="M8 7.2v4" />
                <path d="M8 4.9v.1" />
              </svg>
              <span class="hint-pop" role="tooltip">
                <code>icloud/</code> 是云端目录，跟云端保持一致，云端删了它就跟着清；<code>import/</code>
                是导入目录，迁移过来和其他来源的资源都放这里。要加自己的照片请用「导入」，直接复制进去会让日期取错、重复照片认不出来。
              </span>
            </span>
          </span>
          <code>{{ lib.libraryRoot ?? '—' }}</code>
          <button v-if="lib.libraryRoot" class="meta-copy" type="button" @click="copyPath(lib, 'root')">
            {{ copiedKey === `${lib.id}:root` ? '已复制' : '复制' }}
          </button>
        </div>
        <div class="meta-row">
          <span class="meta-key">缓存</span>
          <code>{{ lib.cacheDir ?? '—' }}</code>
          <button v-if="lib.cacheDir" class="meta-copy" type="button" @click="copyPath(lib, 'cache')">
            {{ copiedKey === `${lib.id}:cache` ? '已复制' : '复制' }}
          </button>
        </div>
        <div class="meta-row">
          <span class="meta-key">会话</span>
          <code>{{ lib.cookieDir ?? '—' }}</code>
          <button v-if="lib.cookieDir" class="meta-copy" type="button" @click="copyPath(lib, 'cookie')">
            {{ copiedKey === `${lib.id}:cookie` ? '已复制' : '复制' }}
          </button>
        </div>
        <div class="meta-row">
          <span class="meta-key">最近同步</span
          ><code>{{ lib.lastSyncAt ? new Date(lib.lastSyncAt).toLocaleString('zh-CN') : '从未' }}</code>
        </div>
      </div>

      <!-- 激活库：一条动作栏 = 「往库里加东西」的两种方式。
           导入照片（本地）与 iCloud 同步并排，右侧跟状态说明。
           iCloud 接口只接受当前激活库，所以整条只对激活库渲染 -->
      <div v-if="isSelected(lib)" class="lib-sync-row">
        <button
          class="btn-ghost lib-action import"
          type="button"
          title="导入本地照片目录（本机迁移 / 其他设备上传）"
          @click="openImport(lib)"
        >
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path d="M8 2.6v7" />
            <path d="m5.2 6.9 2.8 2.8 2.8-2.8" />
            <path d="M3 11.4v1.4a.8.8 0 0 0 .8.8h8.4a.8.8 0 0 0 .8-.8v-1.4" />
          </svg>
          {{ importButtonText(lib) }}
        </button>
        <SyncButton
          :busy="thisLibBusy(lib.id)"
          :finalizing="stats?.sync.libraryId === lib.id && stats?.sync.phase === 'finalizing'"
          :picked="pick[lib.id] ?? null"
          :disabled="otherBusy(lib.id)"
          :locked="authLocked(lib)"
          :locked-hint="authLockHint(lib)"
          @pick="(k) => pickSync(lib.id, k)"
          @run="runSync(lib.id)"
          @cancel="cancelSyncRun(lib.id)"
        />
        <!-- 云端对齐检查已移到左侧导航：它和「云端空间释放」都是库级功能，
             挤在卡片按钮行里会跟导入/同步抢位置，且卡片按钮无法表达
             「这是针对当前库的审计」这层语义 -->
        <span v-if="syncError && (pick[lib.id] || thisLibBusy(lib.id))" class="sync-note err"
          ><i class="sync-dot" aria-hidden="true" />{{ syncError }}</span
        >
        <span v-else-if="thisLibBusy(lib.id)" class="sync-note" :class="syncStatusClass(stats!.sync.status)"
          ><i class="sync-dot" aria-hidden="true" />{{ stats!.sync.message }}</span
        >
        <span
          v-else-if="stats?.sync.status === 'done' && stats.sync.libraryId === lib.id"
          class="sync-note ok"
        >
          <i class="sync-dot" aria-hidden="true" />同步完成，本次下载 {{ stats.sync.downloaded }} 项
        </span>
        <span v-else-if="otherBusy(lib.id) && pick[lib.id]" class="sync-note warn">
          <i class="sync-dot" aria-hidden="true" />其他库同步中，请等待完成后再执行
        </span>
        <!-- 未链接/过期：按钮已锁死，旁边把「为什么点不动、下一步做什么」写清楚 -->
        <span v-else-if="authLocked(lib)" class="sync-note warn">
          <i class="sync-dot" aria-hidden="true" />{{ authLockHint(lib) }}
        </span>
      </div>

      <!-- 非激活库：不再摆一排禁用按钮（锁定同步 + 锁定导入 + 切换，说明还各占一句），
           改成一条说明 + 一个出口。锁定态本来就没法用，摆出来只是噪音 -->
      <div v-else class="lib-inactive-bar">
        <div class="inactive-line">
          <svg class="inactive-lock" viewBox="0 0 24 24" aria-hidden="true">
            <rect x="5" y="10.5" width="14" height="9.5" rx="2.2" />
            <path d="M8.5 10.5V7.8a3.5 3.5 0 0 1 7 0v2.7" />
          </svg>
          <span class="inactive-text">未选中。切换到此库后可导入照片、同步 iCloud、做云端对齐检查</span>
          <button
            class="btn-ghost switch"
            type="button"
            :disabled="switchingId === lib.id"
            title="切换到这个照片库（纯界面切换，不会启动同步）"
            @click="switchTo(lib)"
          >
            <span v-if="switchingId === lib.id" class="spinner" />
            <svg v-else class="switch-ico" viewBox="0 0 16 16" aria-hidden="true">
              <path d="M2.4 8h7.2" />
              <path d="M7 5 10 8l-3 3" />
              <path d="M13.2 3.4v9.2" />
            </svg>
            {{ switchingId === lib.id ? '切换中…' : '切换到此库' }}
          </button>
        </div>
        <!-- 切库失败（如任务在跑 409）就地说清，否则点了没反应 -->
        <p v-if="switchFailId === lib.id && syncError" class="inactive-err" role="alert">{{ syncError }}</p>
      </div>
      <!-- iCloud 同步设置：untilFound / recentLimit 可编辑；其他 icloudpd 官方参数按默认值锁死只读。
           叫「照片库配置」会让人以为照片目录/缓存也能在这里改，实际这两项由程序按库名派生。
           折叠状态下也显示当前两个关键参数，顺序为「标题 → 折叠箭头 → 参数摘要」 -->
      <button
        class="config-toggle"
        type="button"
        :aria-expanded="configOpen === lib.id"
        :title="configBriefTitle(lib)"
        @click="openConfig(lib)"
      >
        <span class="config-toggle-label">iCloud 同步设置</span>
        <svg class="chev" :class="{ open: configOpen === lib.id }" viewBox="0 0 12 12" aria-hidden="true">
          <path d="m3 4.5 3 3 3-3" />
        </svg>
        <span class="config-brief">{{ configBrief(lib) }}</span>
      </button>
      <div v-if="configOpen === lib.id && drafts[lib.id]" class="lib-config">
        <div class="config-edit-row">
          <div class="config-edit-field">
            <label class="config-edit-label" :for="`uf-${lib.id}`">增量 · 连续命中数</label>
            <input
              :id="`uf-${lib.id}`"
              v-model.number="drafts[lib.id].untilFound"
              type="number"
              min="1"
              max="999"
              class="config-input"
            />
            <p class="config-hint">往回扫描时连续 N 个本地已存在就停。默认 20。</p>
          </div>
          <div class="config-edit-field">
            <label class="config-edit-label" :for="`rl-${lib.id}`">下载限量</label>
            <input
              :id="`rl-${lib.id}`"
              v-model.number="drafts[lib.id].recentLimit"
              type="number"
              min="0"
              max="99999"
              class="config-input"
            />
            <p class="config-hint">只处理最近 N 张。填 0 = 全量不限（推荐）。</p>
          </div>
          <div class="config-edit-actions">
            <button
              class="btn-ghost primary"
              type="button"
              :disabled="drafts[lib.id].saving"
              @click="saveConfig(lib)"
            >
              {{ drafts[lib.id].saving ? '保存中…' : drafts[lib.id].saved ? '已保存 ✓' : '保存' }}
            </button>
          </div>
        </div>

        <div class="config-readonly">
          <div class="config-row">
            <span class="config-key">命令模式</span><code>download（只下载，不删除云端照片）</code>
          </div>
          <div class="config-row">
            <span class="config-key">区域</span><code>--domain cn（中国大陆区）</code>
          </div>
          <div class="config-row">
            <span class="config-key">目录结构</span><code>%Y/%m/%d（固定不可更改，代码按此读取）</code>
          </div>
          <div class="config-row">
            <span class="config-key">EXIF</span><code>--set-exif-datetime（写入拍摄时间标签）</code>
          </div>
          <div class="config-row">
            <span class="config-key">会话</span
            ><code>cookie 存于各库 cookies 目录，过期后在主界面/本页重新链接</code>
          </div>
        </div>
      </div>

      <!-- 高级 / 性能：默认开启「同步/导入期间暂停 watcher」，避免大量落盘时 watcher
           反复 stat + 压出重复全库扫描；期间由自适应预览扫描先出首屏、后续稀疏，收尾做全量扫描 -->
      <button
        class="config-toggle"
        type="button"
        :aria-expanded="advancedOpen === lib.id"
        title="批量同步/导入时的后台监听与扫描节奏"
        @click="toggleAdvanced(lib)"
      >
        <span class="config-toggle-label">高级 / 性能</span>
        <svg class="chev" :class="{ open: advancedOpen === lib.id }" viewBox="0 0 12 12" aria-hidden="true">
          <path d="m3 4.5 3 3 3-3" />
        </svg>
        <span class="config-brief">
          {{
            lib.pauseWatcherDuringTransfer === false ? '搬运期间：实时监听' : '搬运期间：暂停监听 + 预览扫描'
          }}
        </span>
      </button>
      <div v-if="advancedOpen === lib.id" class="lib-config">
        <label class="config-check-row">
          <input
            type="checkbox"
            :checked="lib.pauseWatcherDuringTransfer !== false"
            :disabled="advancedSaving === lib.id"
            @change="savePauseWatcher(lib, ($event.target as HTMLInputElement).checked)"
          />
          <span>
            <span class="config-edit-label">同步 / 导入期间暂停目录监听（推荐开启）</span>
            <p class="config-hint">
              批量下载或导入照片时暂时关闭文件监听，避免每张照片落盘都触发扫描。期间会先快速出一屏预览，随后扫描间隔逐步拉长，结束时统一做一次全量扫描并恢复监听。关闭后由文件监听实时发现新照片，大量写入时更耗性能。
            </p>
          </span>
        </label>
        <p v-if="advancedMsg[lib.id]" class="config-hint">{{ advancedMsg[lib.id] }}</p>
      </div>

      <!-- 详情大图缓存：本机派生文件，跟 iCloud 无关，所以放在库卡片而不是「云端空间释放」页。
           折叠态显示「张数 · 体积 · 保留期」，展开才拉统计与清理（避免一进页面就 readdir + 逐张 stat）。
           保留期写在 libraries.detail_cache_days，按库生效，运行期实时可改。 -->
      <button
        class="config-toggle"
        type="button"
        :aria-expanded="cacheOpen === lib.id"
        title="详情页打开时才生成的大图（2560 长边 WebP），本机缓存，与云端无关"
        @click="openCachePanel(lib)"
      >
        <span class="config-toggle-label">详情大图缓存</span>
        <svg class="chev" :class="{ open: cacheOpen === lib.id }" viewBox="0 0 12 12" aria-hidden="true">
          <path d="m3 4.5 3 3 3-3" />
        </svg>
        <span class="config-brief">{{ cacheBrief(lib) }}</span>
      </button>
      <div v-if="cacheOpen === lib.id" class="lib-config">
        <p v-if="cacheInfo[lib.id]?.error" class="cache-err">{{ cacheInfo[lib.id].error }}</p>
        <template v-else>
          <div class="cache-summary">
            <span class="cache-k">当前占用</span>
            <span class="cache-v">
              <template v-if="cacheInfo[lib.id]?.loading">读取中…</template>
              <template v-else>
                {{ (cacheInfo[lib.id]?.count ?? 0).toLocaleString('zh-CN') }} 张 ·
                {{ formatBytes(cacheInfo[lib.id]?.bytes ?? 0) }}
              </template>
            </span>
          </div>
          <div class="cache-summary">
            <span class="cache-k">保留期</span>
            <span class="cache-v">
              <select
                class="cache-select"
                :value="lib.detailCacheDays ?? 90"
                :disabled="cacheSaving === lib.id"
                @change="saveRetainDays(lib, Number(($event.target as HTMLSelectElement).value))"
              >
                <option v-for="o in RETAIN_OPTIONS" :key="o.days" :value="o.days">{{ o.label }}</option>
              </select>
              <span class="cache-hint-inline">超过这段时间没打开过的会被清掉</span>
            </span>
          </div>
          <p class="cache-hint">
            进详情页才生成，约 0.5 MB/张；删掉后下次打开会自动重生成（HEIC 约 1 秒）。照片墙小图不清。
          </p>
          <div class="cache-actions">
            <button
              class="btn-ghost"
              type="button"
              :disabled="cacheSaving === lib.id"
              @click="cleanCache(lib)"
            >
              {{
                cacheSaving === lib.id ? '处理中…' : (lib.detailCacheDays ?? 90) > 0 ? '立即清理' : '全部清理'
              }}
            </button>
            <span v-if="cacheMsg[lib.id]" class="cache-msg">{{ cacheMsg[lib.id] }}</span>
          </div>
        </template>
      </div>

      <!-- icloudpd 运行日志（该库任务输出，按钮下方独立整行，随任务快照更新） -->
      <div v-if="stats?.sync.libraryId === lib.id && syncLogLines.length" class="lib-log">
        <button
          type="button"
          class="lib-log-toggle"
          :aria-expanded="logOpen === lib.id"
          @click="logOpen = logOpen === lib.id ? null : lib.id"
        >
          <span>运行日志（{{ syncLogLines.length }} 行）</span>
          <svg class="chev" :class="{ open: logOpen === lib.id }" viewBox="0 0 12 12" aria-hidden="true">
            <path d="m3 4.5 3 3 3-3" />
          </svg>
        </button>
        <pre v-if="logOpen === lib.id" class="lib-log-box">{{ syncLogLines.join('\n') }}</pre>
      </div>
    </article>
  </TransitionGroup>

  <button class="add-lib-btn" type="button" @click="emit('new-library')">
    <span>+</span> 添加照片库
    <small>新建后可从 iCloud 拉取，或导入本地照片目录</small>
  </button>

  <!-- 删除确认弹窗（仅本地；复选框决定是否连同照片根删除）
       文案按来源分开说：icloud 有云端原件，import 没有。 -->
  <ModalShell v-if="deleteTarget" :z="Z.nested" name="delete-library" @close="deleteTarget = null">
    <section class="delete-dialog" role="dialog" aria-modal="true" aria-labelledby="delete-dialog-title">
      <h3 id="delete-dialog-title">删除照片库「{{ deleteTarget.name }}」</h3>
      <p class="delete-warn">以下内容将被删除：</p>
      <ul class="delete-list">
        <li>照片库注册记录（从列表 / 切换 / 设置中移除）</li>
        <li>本地缓存目录（缩略图 / 数据库 / cookies 会话）</li>
      </ul>
      <label class="delete-check">
        <input v-model="removePhotos" type="checkbox" @change="photoConfirmArmed = false" />
        <span
          >同时删除照片根目录（<code>{{ deleteTarget.libraryRoot ?? '—' }}</code
          >，含你手动放入该目录的任何文件）</span
        >
      </label>

      <!-- 勾选后必须说清两类来源的不同后果。这是本弹窗存在的核心理由：
           导入的照片云端没有原件，是本机独有的一份。 -->
      <div v-if="removePhotos" class="delete-source-split">
        <!-- 有导入资产：红色警告，点明云端没有原件 -->
        <p
          v-if="deleteCopy.importWarning"
          class="delete-danger"
          :class="{ armed: photoConfirmArmed }"
          role="alert"
        >
          <b>{{ deleteCopy.importWarning }}</b>
        </p>
        <!-- 纯 iCloud 库 / iCloud 那一部分的说明（中性色，不是「安全绿灯」） -->
        <p v-if="deleteCopy.allSyncedNote" class="delete-safe-note">{{ deleteCopy.allSyncedNote }}</p>
        <p v-if="deleteCopy.icloudNote" class="delete-safe-note">{{ deleteCopy.icloudNote }}</p>
      </div>

      <!-- R-21：勾选后必须说清后果，并且要再点一次按钮才真正删（默认不勾选）。
           文案随二次确认状态切换，两段共用一个提示框（不在弹窗里堆两条红字） -->
      <p v-if="removePhotos" class="delete-danger" :class="{ armed: photoConfirmArmed }" role="alert">
        <template v-if="photoConfirmArmed">
          <b>已进入确认状态</b>：再点一次下方按钮，上述目录内的全部文件
          （含你手动放入的）将被永久删除，且<b>不进回收站、无法恢复</b>。
        </template>
        <template v-else>
          勾选后上述目录内的<b>全部文件（含你手动放入的）会被永久删除且不进回收站</b>，无法恢复。
        </template>
      </p>
      <ErrorBox v-if="deleteError" :text="deleteError" />
      <footer class="delete-actions">
        <button class="onboard-btn" type="button" @click="deleteTarget = null">取消</button>
        <button
          class="onboard-btn danger"
          :class="{ 'armed-wait': removePhotos && !photoConfirmArmed, armed: photoConfirmArmed }"
          type="button"
          :disabled="deleting"
          @click="confirmDelete"
        >
          <svg v-if="photoConfirmArmed" class="armed-ico" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M8 2.2 14.4 13.4H1.6L8 2.2Z" />
            <path d="M8 6.2v3.4M8 11.6v.1" />
          </svg>
          {{ deleteCopy.buttonLabel }}
        </button>
      </footer>
    </section>
  </ModalShell>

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
/* 疑似重复：橙色系提示条，与「未链接」同族但更安静 —— 它不是错误，只是待办 */
.lib-card-dup {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
  margin: 8px 0 2px;
  padding: 7px 10px;
  font-size: 11.5px;
  /* 走 --warn* 令牌：写死 rgba 在深色主题下会糊成一片 */
  background: var(--warn-bg);
  border-radius: 8px;
}
.dup-key {
  flex: none;
  color: var(--warn);
  font-weight: 600;
}
.dup-desc {
  color: var(--text-2);
}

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
  color: var(--text-2);
  font-size: 12px;
}
.settings-link {
  border: 0;
  background: transparent;
  color: #4384ee;
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}

/* 卡片底：设置面板本身也是 --bg-panel，若卡片同色就只剩一圈淡边，未激活库看着像
 * 裸边框而不是卡片。用 --bg-meta 的浅底纹托出卡片面，再加一层轻阴影与背景分层；
 * 当前库仍由下面的蓝色渐变底 + 蓝环强调，不会抢掉「当前」的辨识度。 */
.lib-card {
  position: relative;
  margin-bottom: 10px;
  padding: 13px 15px;
  border: 1px solid var(--border);
  border-radius: 11px;
  background: var(--bg-meta);
  box-shadow: 0 1px 3px rgb(0 0 0 / 7%);
  transition:
    border-color 0.18s ease,
    box-shadow 0.18s ease,
    background 0.18s ease;
}
/* 当前库：一层描边 + 一层淡底，扫视时不用读文字就能定位。
 *
 * 曾用「左侧 3px 蓝色竖条」做纵向扫视锚点，但它必然歪：
 *   ① absolute 条的宽度只有 3px，而它声明的水平圆角是 10px —— CSS 规定相邻两个圆角
 *      半径之和超过边的长度时按比例等比缩小所有半径，3px 宽的条最终被压成 <2px 的
 *      圆角，渲染出来近乎直角，与卡片的 11px 圆角错位（左上/左下冒出方角）；
 *   ② 竖条贴在 border 内侧，于是左边 = 1px 边框 + 3px 条 = 4px，其余三边 1px，
 *      四边粗细不匀，整圈描边看起来是「歪」的。
 * 现在改成 box-shadow 同心环：外扩 1px 且完全跟随 border-radius，四边绝对等宽，
 * 视觉上把 1px 边框加厚到 2px，既有存在感又不会出现任何对齐问题。 */
.lib-card.current {
  border-color: rgb(67 132 238 / 55%);
  box-shadow:
    0 0 0 1px rgb(67 132 238 / 28%),
    0 3px 10px rgb(67 132 238 / 12%);
  background:
    linear-gradient(90deg, rgb(67 132 238 / 10%), rgb(67 132 238 / 3%) 52%, transparent 82%), var(--bg-panel);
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

/* 一次性高亮脉冲：用伪元素而不是直接给 .lib-card 加动画，因为 .current 自己就在用
 * box-shadow 画同心环，两处抢同一个属性会互相清掉。inset:-1px 与那道环同宽。 */
.lib-card::after {
  content: '';
  position: absolute;
  inset: -1px;
  border-radius: inherit;
  pointer-events: none;
  opacity: 0;
}
.lib-card.swapped::after {
  animation: lib-swap-ring 1.3s ease-out;
}
@keyframes lib-swap-ring {
  0% {
    opacity: 1;
    box-shadow: 0 0 0 0 rgb(67 132 238 / 45%);
  }
  100% {
    opacity: 0;
    box-shadow: 0 0 0 12px rgb(67 132 238 / 0%);
  }
}

.lib-card-head {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  justify-content: space-between;
}
.lib-card-title-wrap {
  display: flex;
  align-items: center;
  gap: 7px;
  flex-wrap: wrap;
  min-width: 0;
}
.lib-card-name {
  font-size: 14px;
  font-weight: 700;
  line-height: 1.3;
}
.pill {
  display: inline-flex;
  align-items: center;
  height: 18px;
  padding: 0 8px;
  border-radius: 5px;
  font-size: 10.5px;
  font-weight: 600;
  line-height: 1;
}
/* 当前：蓝色实心胶囊，一眼识别激活库 */
.pill.current {
  background: #4384ee;
  color: #fff;
}
.pill.ok {
  background: rgb(44 154 97 / 12%);
  color: #2c9a61;
}
.pill.warn {
  background: rgb(255 159 10 / 14%);
  color: #a87515;
}
/* 未激活：中性灰。与蓝色「当前」成对，但比橙色「未链接」安静——
   未激活只是「当前没在用」，不是需要处理的异常 */
.pill.idle {
  background: var(--bg-field);
  color: var(--text-2);
}
.lib-card-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}
/* 「更多」：把低频/危险操作收进菜单，标题行只剩一个入口 */
.more-wrap {
  position: relative;
  display: inline-flex;
}
.btn-ghost.more {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 24px;
  padding: 0;
  color: var(--text-2);
}
.btn-ghost.more svg {
  width: 14px;
  height: 14px;
  fill: currentColor;
}
.btn-ghost.more:hover {
  color: var(--text-1);
}
.more-menu {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  z-index: 40;
  min-width: 158px;
  padding: 4px;
  border: 1px solid var(--border);
  border-radius: 9px;
  background: var(--bg-panel);
  box-shadow: 0 10px 28px rgb(15 23 42 / 16%);
  animation: more-pop 0.12s ease;
}
@keyframes more-pop {
  from {
    opacity: 0;
    transform: translateY(-3px);
  }
  to {
    opacity: 1;
    transform: none;
  }
}
.more-menu button {
  display: flex;
  align-items: center;
  gap: 7px;
  width: 100%;
  padding: 7px 9px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--text-1);
  font: inherit;
  font-size: 11.5px;
  text-align: left;
  white-space: nowrap;
  cursor: pointer;
}
.more-menu button svg {
  width: 13px;
  height: 13px;
  flex: 0 0 auto;
  fill: none;
  stroke: var(--text-3);
  stroke-width: 1.6;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.more-menu button:hover {
  background: rgb(67 132 238 / 9%);
  color: #3577dc;
}
.more-menu button:hover svg {
  stroke: #3577dc;
}
.more-menu button.danger {
  color: #d05245;
}
.more-menu button.danger svg {
  stroke: #d05245;
}
.more-menu button.danger:hover {
  background: rgb(208 82 69 / 9%);
  color: #d05245;
}
.btn-ghost {
  padding: 4px 10px;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: transparent;
  color: var(--text-2);
  font: inherit;
  font-size: 11.5px;
  cursor: pointer;
}
.btn-ghost:hover {
  background: var(--bg-field-hover);
  color: var(--text-1);
}
/* 「切换照片库」：蓝色描边 + 图标，比灰描边的「刷新链接/删除」高一级，
   但不用实心块——卡片里已有蓝色「当前」徽标，再加实心按钮会打架 */
.btn-ghost.switch {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  white-space: nowrap;
  border-color: #4384ee;
  color: #4384ee;
}
.btn-ghost.switch:hover {
  background: rgb(67 132 238 / 10%);
  color: #4384ee;
}
.btn-ghost.switch:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.switch-ico {
  width: 12px;
  height: 12px;
  flex-shrink: 0;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.5;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.btn-ghost:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
/* 「链接 iCloud」「导入」：把照片弄进来的两条路径，是卡片里最主要的动作。
   淡蓝底 + 蓝字比灰描边高一级，又不用实心块——标题行已有蓝色「当前」胶囊，
   两个实心按钮会互相打架。同时这两个按钮带 inline-flex 以容纳锁图标 */
.btn-ghost.accent {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  border-color: rgb(67 132 238 / 40%);
  background: rgb(67 132 238 / 8%);
  color: #3577dc;
  font-weight: 600;
}
.btn-ghost.accent:hover {
  border-color: #4384ee;
  background: rgb(67 132 238 / 15%);
  color: #2f6ed0;
}
/* 信息列表：label 固定宽灰色，value 主色，扫读对齐 */
.lib-card-meta {
  margin-top: 10px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.meta-row {
  display: flex;
  align-items: baseline;
  gap: 10px;
  font-size: 11.5px;
}
.meta-key {
  flex: 0 0 56px;
  color: var(--text-3);
  font-size: 11px;
}
.meta-row code {
  font-family: ui-monospace, Consolas, monospace;
  font-size: 11px;
  color: var(--text-2);
  word-break: break-all;
}
/* 路径行右侧的「复制」按钮：靠右对齐，弱化到不像主要操作 */
.meta-copy {
  margin-left: auto;
  flex: 0 0 auto;
  padding: 0 6px;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: transparent;
  color: var(--text-3);
  font-size: 10.5px;
  line-height: 16px;
  cursor: pointer;
}
.meta-copy:hover {
  border-color: #4384ee;
  color: #4384ee;
}
/* 目录说明：挂在「目录」二字旁的提示图标上，hover / 键盘聚焦时浮出气泡。
   不占一整行，也不与正文抢注意力 */
.hint-wrap {
  position: relative;
  display: inline-flex;
  align-items: center;
  flex: 0 0 auto;
  vertical-align: -1px;
  outline: none;
}
.hint-ico {
  width: 12px;
  height: 12px;
  fill: none;
  stroke: var(--text-3);
  stroke-width: 1.6;
  stroke-linecap: round;
  cursor: help;
  transition: stroke 0.14s ease;
}
.hint-wrap:hover .hint-ico,
.hint-wrap:focus-visible .hint-ico {
  stroke: #4384ee;
}
/* 气泡里的路径名与正文同字号同档，只换等宽字体，避免 monospace 默认尺寸把行撑高 */
.hint-pop code {
  font-family: ui-monospace, Consolas, monospace;
  font-size: 10.5px;
  color: var(--text-1);
}
.hint-pop {
  position: absolute;
  left: -8px;
  top: calc(100% + 7px);
  z-index: 40;
  box-sizing: border-box;
  width: 238px;
  padding: 8px 10px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg-panel);
  box-shadow: 0 8px 24px rgb(15 23 42 / 16%);
  color: var(--text-2);
  font-size: 11px;
  font-weight: 400;
  line-height: 1.55;
  white-space: normal;
  opacity: 0;
  visibility: hidden;
  transform: translateY(-3px);
  transition:
    opacity 0.14s ease,
    transform 0.14s ease,
    visibility 0.14s;
  pointer-events: none;
}
.hint-wrap:hover .hint-pop,
.hint-wrap:focus-visible .hint-pop {
  opacity: 1;
  visibility: visible;
  transform: none;
}
/* 计数：一行主摘要 + 下面两行来源明细。
 * 之前三行同字号同颜色糊成一块，扫一眼分不清哪行是总量；现在只有
 * 「共 N 项」是深色 12px，其余全部压到 11px 淡灰，层级一眼可辨。 */
.lib-card-count {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 4px 8px;
  margin-top: 6px;
}
.count-total {
  color: var(--text-2);
  font-size: 12px;
  font-weight: 600;
}
.count-rest {
  color: var(--text-3);
  font-size: 11px;
}
/* 来源明细：一道 1px 竖线 + 9px 缩进，明确「这两行是上面那个数的拆解」。
 * 不画框、不上底色——竖线只是一条引导线，不是把一个区块框起来。
 * grid 的 auto 列让「云端目录」「导入目录」两个标签自然左对齐。 */
.lib-card-breakdown {
  display: grid;
  grid-template-columns: auto 1fr;
  gap: 2px 12px;
  margin: 3px 0 0 1px;
  padding-left: 9px;
  border-left: 1px solid var(--border);
  color: var(--text-3);
  font-size: 11px;
}
/* 标签里的路径：中文术语在前、实际目录名在后。路径同色同档，只是等宽，
 * 不另加底色——这里要的是「术语对应哪个目录」，不是强调路径本身 */
.bd-key code {
  font-family: ui-monospace, Consolas, monospace;
  font-size: 10.5px;
}

/* iCloud 同步设置展开区 */
.config-toggle {
  display: flex;
  align-items: center;
  gap: 5px;
  width: 100%;
  margin-top: 9px;
  padding: 3px 2px;
  border: 0;
  background: transparent;
  color: #4384ee;
  font: inherit;
  font-size: 11.5px;
  font-weight: 600;
  text-align: left;
  cursor: pointer;
}
.config-toggle-label {
  flex-shrink: 0;
}
/* 参数摘要：跟在折叠箭头之后，灰字细体，靠颜色与字重区分层级；
   不做 flex:1 / 右对齐——那样会被中间留白拉成互不相干的左右两块。
   窄屏时先压缩这一段（ellipsis），保证标题与箭头始终可见 */
.config-brief {
  min-width: 0;
  margin-left: 4px;
  overflow: hidden;
  color: var(--text-3);
  font-size: 11px;
  font-weight: 400;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.config-toggle .chev {
  flex-shrink: 0;
  width: 11px;
  height: 11px;
  fill: none;
  stroke: currentColor;
  stroke-width: 2;
  stroke-linecap: round;
  stroke-linejoin: round;
  transition: transform 0.15s;
}
.config-toggle .chev.open {
  transform: rotate(180deg);
}
.lib-config {
  margin-top: 8px;
  padding: 12px 14px 6px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--bg-field);
}
/* 可编辑区 */
.config-edit-row {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  gap: 14px;
  padding-bottom: 10px;
  margin-bottom: 8px;
  border-bottom: 1px solid var(--border);
}
.config-edit-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 140px;
}
.config-edit-label {
  font-size: 11px;
  color: var(--text-3);
  font-weight: 600;
  line-height: 1.4;
}
.config-input {
  width: 110px;
  height: 28px;
  padding: 0 9px;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: var(--bg-panel);
  color: var(--text-1);
  font: inherit;
  font-size: 12px;
  box-sizing: border-box;
}
.config-input:focus {
  outline: none;
  border-color: #4384ee;
  box-shadow: 0 0 0 2px rgb(67 132 238 / 15%);
}
.config-hint {
  margin: 0;
  font-size: 10.5px;
  color: var(--text-3);
  line-height: 1.4;
  max-width: 220px;
  min-height: 2.8em;
}
.config-edit-actions {
  align-self: flex-end;
  padding-bottom: 1px;
}
.btn-ghost.primary {
  height: 28px;
  padding: 0 14px;
  border-color: #4384ee;
  color: #4384ee;
}
.btn-ghost.primary:hover {
  background: rgb(67 132 238 / 10%);
}
.btn-ghost.primary:disabled {
  opacity: 0.6;
  cursor: default;
}
/* 只读参数区 */
.config-readonly {
  padding-bottom: 4px;
}
.config-check-row {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  cursor: pointer;
}
.config-check-row input[type='checkbox'] {
  margin-top: 2px;
  flex-shrink: 0;
}

/* 详情大图缓存展开区：与 iCloud 同步设置共用 .lib-config 外壳，内部只需几行摘要 */
.cache-summary {
  display: flex;
  align-items: baseline;
  gap: 10px;
  padding: 3px 0;
  font-size: 11.5px;
}
.cache-k {
  flex: 0 0 62px;
  color: var(--text-3);
}
.cache-v {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  color: var(--text-1);
}
.cache-select {
  height: 26px;
  padding: 0 7px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg-panel);
  color: var(--text-1);
  font: inherit;
  font-size: 11.5px;
  cursor: pointer;
}
.cache-select:focus {
  outline: none;
  border-color: #4384ee;
  box-shadow: 0 0 0 2px rgb(67 132 238 / 15%);
}
.cache-select:disabled {
  opacity: 0.6;
  cursor: default;
}
.cache-hint-inline {
  color: var(--text-3);
  font-size: 10.5px;
}
.cache-hint {
  margin: 4px 0 0;
  font-size: 10.5px;
  line-height: 1.55;
  color: var(--text-3);
}
.cache-actions {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-top: 9px;
  padding-bottom: 4px;
}
.cache-msg {
  font-size: 10.5px;
  color: var(--text-3);
}
.cache-err {
  margin: 2px 0 6px;
  font-size: 11px;
  color: #b07400;
  line-height: 1.5;
}
/* 激活库动作栏：「导入照片」与「iCloud 同步」并排——两者都是往库里加内容，
   放同一行比散落在标题行/卡片底部更容易理解。窄屏允许换行，状态说明自然落到下一步 */
.lib-sync-row {
  display: flex;
  align-items: center;
  gap: 9px;
  flex-wrap: wrap;
  margin-top: 10px;
  padding-top: 10px;
  border-top: 1px dashed var(--border);
}
/* 动作栏三个按钮共用一套外观：白底 + 灰边 + 深色字 + 极轻阴影。
 *
 * 为什么不再给「导入照片」「云端对齐检查」上淡蓝底（accent）：
 * 三个按钮并排时，蓝底蓝字 / 白底深字 / 白底蓝字三种写法各说各话，
 * 一眼看过去分不清谁是主谁是次，反倒显得零碎。统一成中性按钮后，
 * 这一行就是一个动作组，主次交给文案和位置去表达。
 *
 * 尺寸/圆角/字重/阴影全部对齐 SyncButton 的 .sync-btn，否则同步按钮切到
 * 「取消」态（min-width 64）时整行会有 1px 的高度跳动。 */
.btn-ghost.lib-action {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  padding: 0 12px;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: var(--bg-panel);
  color: var(--text-1);
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
  box-shadow: 0 1px 2px rgb(15 23 42 / 4%);
  transition: all 0.18s ease;
}
/* hover 也照抄 .sync-btn：只换边线和字色，底仍保持白（.btn-ghost:hover 会给淡灰底，
 * 特异性低于本规则但属性会被继承，所以这里必须显式写回白底） */
.btn-ghost.lib-action:hover {
  background: var(--bg-panel);
  border-color: #4384ee;
  color: #4384ee;
  box-shadow: 0 2px 6px rgb(10 132 255 / 12%);
}
.btn-ghost.lib-action:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}
/* 入口页主动作「开始对齐检查」：这一页只有发起对比这一个动作，淡蓝底表达主次。
 * 它不在「导入 / 同步」那条三按钮行里，不违反上面「一行统一中性外观」的约定 ——
 * 那条说的是并排三颗按钮各上各的色会分不清主次，不是禁止单独一颗做主按钮。 */
.btn-ghost.lib-action.accent {
  border-color: rgb(67 132 238 / 40%);
  background: rgb(67 132 238 / 8%);
  color: #3577dc;
}
.btn-ghost.lib-action.accent:hover {
  border-color: #4384ee;
  background: rgb(67 132 238 / 15%);
  color: #2f6ed0;
}
/* 执行中的主按钮虽然 disabled，但不该被压暗：它表达的是「正在进行」，
 * 沿用 :disabled 的 0.6 透明度读起来像「这功能坏了/不可用」。转圈本身就说明不能点。 */
.btn-ghost.lib-action.running:disabled {
  opacity: 1;
  cursor: default;
}
.btn-ghost.lib-action svg {
  width: 12px;
  height: 12px;
  flex-shrink: 0;
  fill: none;
  stroke: currentColor;
  stroke-width: 2;
  stroke-linecap: round;
  stroke-linejoin: round;
}
/* 非激活库：一条说明 + 一个出口。原先这里是「锁定同步按钮 + 一句说明 + 锁定导入按钮」，
   三个东西都在说同一件事（先切换），现在合并成一条 */
.lib-inactive-bar {
  display: grid;
  gap: 6px;
  margin-top: 10px;
  padding: 9px 11px;
  border: 1px dashed var(--border);
  border-radius: 9px;
  background: var(--bg-field);
}
.inactive-line {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.inactive-err {
  margin: 0;
  color: #d05245;
  font-size: 11px;
  line-height: 1.5;
}
.inactive-lock {
  width: 13px;
  height: 13px;
  flex: 0 0 auto;
  fill: none;
  stroke: var(--text-3);
  stroke-width: 2;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.inactive-text {
  color: var(--text-2);
  font-size: 11px;
  line-height: 1.5;
}
.inactive-line .btn-ghost.switch {
  margin-left: auto;
  flex-shrink: 0;
}
/* 「切换到此库」按钮的加载指示（现在这个按钮在非激活提示条里，
   选择器要跟着一起改，否则 spinner 会退化成无样式的 span） */
.lib-inactive-bar .spinner {
  display: inline-block;
  width: 11px;
  height: 11px;
  margin-right: 6px;
  border: 2px solid color-mix(in srgb, currentColor 22%, transparent);
  border-top-color: currentColor;
  border-radius: 50%;
  animation: lib-switch-spin 0.8s linear infinite;
  vertical-align: -1px;
}
@keyframes lib-switch-spin {
  to {
    transform: rotate(360deg);
  }
}
/* 运行日志折叠面板（同步按钮行下方独立整行） */
.lib-log {
  margin: 8px 0 2px;
}
.lib-log-toggle {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  padding: 3px 0;
  border: none;
  background: none;
  color: var(--text-2);
  font: inherit;
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
}
.lib-log-toggle:hover {
  color: var(--text-1);
}
.lib-log-toggle .chev {
  width: 11px;
  height: 11px;
  margin-left: auto;
  fill: none;
  stroke: currentColor;
  stroke-width: 2;
  stroke-linecap: round;
  stroke-linejoin: round;
  transition: transform 0.15s;
}
.lib-log-toggle .chev.open {
  transform: rotate(180deg);
}
.lib-log-box {
  margin: 6px 0 2px;
  max-height: 240px;
  overflow: auto;
  padding: 8px 10px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg-log, rgb(0 0 0 / 55%));
  color: #9cdcfe;
  font:
    11px/1.5 Consolas,
    'Courier New',
    monospace;
  white-space: pre-wrap;
  word-break: break-all;
}

/* 同步按钮本体样式统一在共享组件 SyncButton.vue（scoped），此处仅保留提示行 */
.sync-note {
  color: var(--text-2);
  font-size: 11px;
  display: inline-flex;
  align-items: center;
}
.sync-note.err {
  color: var(--text-2);
}
.sync-note.ok {
  color: var(--text-2);
}
.sync-note.warn {
  color: var(--text-2);
}
.sync-dot {
  display: inline-block;
  width: 6px;
  height: 6px;
  margin-right: 6px;
  border-radius: 50%;
  background: var(--text-3);
  flex-shrink: 0;
}
.sync-note.info .sync-dot {
  background: #4384ee;
}
.sync-note.warn .sync-dot {
  background: #d97706;
  animation: sv-dot-pulse 1.6s ease-in-out infinite;
}
.sync-note.ok .sync-dot {
  background: #16a34a;
}
.sync-note.err .sync-dot {
  background: #d05245;
}
@keyframes sv-dot-pulse {
  0%,
  100% {
    opacity: 1;
    transform: scale(1);
  }
  50% {
    opacity: 0.4;
    transform: scale(0.8);
  }
}

.add-lib-btn {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 13px 15px;
  border: 1px dashed var(--border);
  border-radius: 11px;
  background: transparent;
  color: #4384ee;
  font: inherit;
  font-size: 12.5px;
  cursor: pointer;
}
.add-lib-btn:hover {
  background: rgb(67 132 238 / 5%);
}
.add-lib-btn span {
  font-weight: 700;
}
.add-lib-btn small {
  color: var(--text-3);
  font-size: 11px;
  font-weight: 400;
}

.config-card {
  padding: 13px 15px;
  border: 1px solid var(--border);
  border-radius: 11px;
  background: var(--bg-panel);
}
.config-row {
  display: flex;
  gap: 12px;
  padding: 6px 0;
  font-size: 12px;
}
.config-key {
  flex: 0 0 90px;
  color: #4384ee;
  font-weight: 600;
}
.config-row code {
  font-family: ui-monospace, Consolas, monospace;
  font-size: 11.5px;
  word-break: break-all;
}
.config-note {
  margin-top: 10px;
  color: var(--text-3);
  font-size: 11px;
}

/* 删除确认弹窗 */
.delete-dialog {
  width: min(420px, 100%);
  padding: 20px 22px 18px;
  border: 1px solid var(--border);
  border-radius: 14px;
  background: var(--bg-panel);
  color: var(--text-1);
  box-shadow: 0 20px 60px rgb(0 0 0 / 22%);
}
.delete-dialog h3 {
  margin: 0 0 10px;
  font-size: 15px;
}
.delete-warn {
  margin: 0 0 8px;
  color: var(--text-2);
  font-size: 12px;
  line-height: 1.6;
}
.delete-list {
  margin: 0 0 12px;
  padding-left: 18px;
  color: var(--text-2);
  font-size: 12px;
  line-height: 1.8;
}
.delete-check {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: 9px;
  background: var(--bg-field);
  font-size: 12px;
  color: var(--text-1);
  line-height: 1.55;
  cursor: pointer;
}
.delete-check input {
  margin-top: 2px;
}
.delete-check code {
  font-family: ui-monospace, Consolas, monospace;
  font-size: 11px;
  word-break: break-all;
}
/* 勾选「删除照片副本」后的后果说明（R-21：二次确认前置提示） */
.delete-danger {
  margin: 8px 0 0;
  padding: 8px 10px;
  border: 1px solid rgb(208 82 69 / 28%);
  border-radius: 8px;
  background: rgb(208 82 69 / 8%);
  color: #d05245;
  font-size: 11px;
  line-height: 1.6;
}
/* 进入二次确认：框线由淡红转实红、底色加深，与按钮的深红一起表达「已经进入下一步」 */
.delete-danger.armed {
  border-color: #d05245;
  background: rgb(208 82 69 / 16%);
}
/*
 * 按来源分述的容器（S4）：上面一条讲「导入的照片会永久丢失」，下面一条讲
 * 「iCloud 的副本云端还有」。两块之间给一点间距，让它们读起来是两件事，
 * 而不是同一段警告的两句话。
 */
.delete-source-split {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: 8px;
}
/*
 * 「这一类删了也没关系」的说明。刻意用中性色而不是绿色——
 * 绿色会读成「安全，可以放心删」，而它真正的意思是「这部分有云端备份」。
 */
.delete-safe-note {
  margin: 0;
  padding: 8px 10px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg-field);
  color: var(--text-2);
  font-size: 11px;
  line-height: 1.6;
}
.delete-actions {
  display: flex;
  justify-content: flex-end;
  gap: 9px;
  margin-top: 16px;
}
.onboard-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  padding: 7px 13px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg-panel);
  color: var(--text-1);
  font: inherit;
  font-size: 12px;
  white-space: nowrap;
  cursor: pointer;
}
.onboard-btn.danger {
  border-color: #d05245;
  background: #d05245;
  color: #fff;
}
/* 预备态（勾选删副本后的第一次点击前）：描边而非实心，与最终确认拉开差异 */
.onboard-btn.danger.armed-wait {
  background: transparent;
  color: #d05245;
}
.onboard-btn.danger.armed-wait:hover {
  background: rgb(208 82 69 / 9%);
}
/* 最终确认态：只把底色加深 + 弹跳一次。
   不再加 box-shadow 外光环——那圈半透明红外扩会和按钮自身的 1px 边框叠成「双层框」，很显脏 */
.onboard-btn.armed {
  background: #b83c30;
  border-color: #b83c30;
  animation: armed-pop 0.32s ease-out;
}
.onboard-btn.armed:hover {
  background: #a5342a;
  border-color: #a5342a;
}
@keyframes armed-pop {
  0% {
    transform: scale(0.96);
  }
  55% {
    transform: scale(1.03);
  }
  100% {
    transform: scale(1);
  }
}
@media (prefers-reduced-motion: reduce) {
  .onboard-btn.armed {
    animation: none;
  }
  /* 切库动效同样遵守系统设置：位移与脉冲全关，滚动改瞬时（switchTo 里按同一媒体查询决定） */
  .lib-list-move,
  .lib-list-enter-active,
  .lib-list-leave-active {
    transition: none;
  }
  .lib-card.swapped::after {
    animation: none;
  }
}
.armed-ico {
  width: 12px;
  height: 12px;
  flex-shrink: 0;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.6;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.onboard-btn:disabled {
  opacity: 0.55;
  cursor: wait;
}
</style>
