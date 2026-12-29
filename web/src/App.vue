<script setup lang="ts">
/**
 * 根组件
 *
 * 结构对标 iCloud 网页端：
 * - 顶部细标题栏（当前显示照片统计 + 设置入口）
 * - 主体 = 路由出口（网格 / 详情）
 * - 启动时拉一次统计并自动开始首页加载
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { fetchLibraries, setThumbLibrary, fetchSession, logout as logoutApi } from './api/client'
import { selectedLibraryId, setSelectedLibrary, ensureSelectedLibrary } from './stores/librarySelection'
import { toast } from './stores/toast'
import { useAssetStore } from './stores/assets'
import { useSearchStore } from './stores/search'
import { useSelectionStore } from './stores/selection'
import { useFilterStore } from './stores/filter'
import { useTaskStore } from './stores/tasks'
import { startTaskAssetSync } from './stores/taskAssetSync'
import type { LibraryInfo, SessionInfo, SessionUser } from './types'
import { useRoute, useRouter } from 'vue-router'
import OnboardingView from './components/OnboardingView.vue'
import AuthDialog from './components/AuthDialog.vue'
import SettingsView from './components/SettingsView.vue'
import Topbar from './components/Topbar.vue'
import ToastHost from './components/ToastHost.vue'
import ThumbFailuresDialog from './components/ThumbFailuresDialog.vue'
import LoginView from './views/LoginView.vue'
import ChangePasswordDialog from './components/ChangePasswordDialog.vue'
import ModalShell from './components/base/ModalShell.vue'
import ErrorBox from './components/base/ErrorBox.vue'
import { Z } from './utils/layers'

/**
 * 应用账号会话。
 *
 * 四种状态必须分清，它们的界面完全不同：
 *   ① `sessionChecked=false` → 还不知道，别渲染主界面（否则会先闪一下空照片墙）
 *   ② `user === null` 且 `setupRequired` → 首次设置页
 *   ③ `user === null` → 未登录 → 登录页
 *   ④ 有 user → 正常主界面
 *
 * 没有「本机免登录」：空白安装先由首次设置页创建管理员，其后所有设备一视同仁。
 */
const session = ref<SessionInfo | null>(null)
const sessionChecked = ref(false)
const currentUser = computed<SessionUser | null>(() => session.value?.user ?? null)

async function loadSession(): Promise<void> {
  try {
    session.value = await fetchSession()
  } catch {
    // 后端未就绪：先当「未登录」处理。tasks.online 变 true 后会再拉一次（见下方 watch）
    session.value = null
  } finally {
    sessionChecked.value = true
  }
}

/** 登录/首次设置成功、改完密码：重拉会话，再启动主界面所需的一切 */
async function onLoginDone(): Promise<void> {
  await loadSession()
  if (!currentUser.value) return
  await checkLibraries()
  tasks.start()
}

/**
 * 改完自己的密码。
 *
 * 必须重拉会话而不是只关弹窗：`usesInitialPassword` 从 true 变 false，
 * 顶栏那条「你正在使用初始密码」的提示要跟着消失。
 */
async function onPasswordChanged(): Promise<void> {
  passwordOpen.value = false
  await loadSession()
  toast.info('密码已修改')
}

/**
 * 会话失效（被踢 / 过期 / 登出）：回到登录页。
 *
 * 由 http 层的 401 兜底事件触发，覆盖「用户正在操作时被踢下线」——
 * 这种情况下各个接口会一起报 401，逐个 catch 只会得到一屏红色错误。
 */
function onSessionLost(): void {
  tasks.stop()
  session.value = null
  sessionChecked.value = true
  settingsOpen.value = false
  // 换账号后必须重新拉库列表/重新选择库，不能沿用上一个账号的选中 cookie
  librariesChecked.value = false
  libraries.value = []
  setSelectedLibrary(null)
}

async function doLogout(): Promise<void> {
  try {
    await logoutApi()
  } catch {
    // 登出失败也要离开主界面：会话是否真的失效由后端决定，留着只会全是 401
  }
  onSessionLost()
  // 登出后回到照片墙：详情页 / 任何带 id 的地址在会话清空后都只剩一屏 401
  void router.replace('/')
  toast.info('已退出登录')
}

/** 全局任务状态（stats / 扫描 / 同步 / 导入）由 tasks store 统一持有与轮询 */
const tasks = useTaskStore()
/** 任务快照 → 照片墙刷新的跨 store 协调器（避免 tasks store 直接调用 assetStore） */
const stopTaskAssetSync = startTaskAssetSync()
const route = useRoute()
const router = useRouter()
const assetStore = useAssetStore()
const searchStore = useSearchStore()
const selectionStore = useSelectionStore()
const filterStore = useFilterStore()

/**
 * 顶栏已经整体搬进 `components/Topbar.vue`（阶段 4-4b），状态描述派生由它自己
 * 调 `useTopbarStatus()` 取。本文件只剩 `stats` 一处用途（引导页 / 切库确认要看
 * 当前库），所以直接读 store，不再为此多建一份 composable 实例——那会多挂一个
 * 每秒空的倒计时。
 */
const stats = computed(() => tasks.stats)

/** P0：照片库引导 / 认证 / 同步按钮 */
const onboardingOpen = ref(false)
const authDialogOpen = ref(false)
const librariesChecked = ref(false)
/**
 * 顶栏操作错误提示（R-30）。
 * 以前这个 ref 只赋值、模板从未渲染 → 「同步中切库被 409 拒绝」等失败完全静默：
 * 菜单直接关掉、库名没变，用户只会反复点。现在由顶栏下方的浮层提示呈现。
 */
const syncError = ref('')
let syncErrorTimer: number | undefined
/** 自动消失延时：后端文案偏长（如「同步任务执行中，请先等待完成或取消后再切换照片库」），
 *  8 秒是「能读完但不至于一直挂着」的折中；鼠标悬停时会暂停计时 */
const SYNC_ERROR_TTL = 8000

/** 启动（或重启）自动消失计时 */
function armSyncErrorTimer(): void {
  window.clearTimeout(syncErrorTimer)
  syncErrorTimer = window.setTimeout(() => {
    syncError.value = ''
  }, SYNC_ERROR_TTL)
}

watch(syncError, (msg) => {
  window.clearTimeout(syncErrorTimer)
  if (!msg) return
  armSyncErrorTimer()
})

/** 鼠标移入浮层：暂停自动消失（长文案不会读到一半就消失） */
function holdSyncError(): void {
  window.clearTimeout(syncErrorTimer)
}

/** 鼠标移出浮层：重新计满 8 秒 */
function resumeSyncError(): void {
  if (syncError.value) armSyncErrorTimer()
}

/** 修改自己密码的弹窗（顶栏用户菜单 → 修改密码；管理台里是超管给别人改，两者不共用） */
const passwordOpen = ref(false)

/**
 * 用户手动关掉了「初始密码」提示条。
 *
 * 只存在内存里、刷新就回来：这是个提醒，不是设置项。持久化它需要 localStorage
 * 或再加一个后端字段，而「每次开页面提醒一次」本来就是想要的效果。
 */
const initialPasswordHintDismissed = ref(false)

/** 只在「还在用初始密码」且没被关掉时显示 */
const showInitialPasswordHint = computed(
  () => currentUser.value?.usesInitialPassword === true && !initialPasswordHintDismissed.value,
)

/** P0：右上角库切换下拉 + 设置中心 */
const settingsOpen = ref(false)
const libraries = ref<LibraryInfo[]>([])
/** 认证面板目标库（主界面重新链接 / 设置中心重新链接共用） */
const authTarget = ref<{ id: number; name: string; account: string | null; autoStart: boolean } | null>(null)

/** 拉取库列表（右上角下拉数据源），顺便校正当前选中库（本地状态） */
async function refreshLibraries(): Promise<void> {
  try {
    const list = (await fetchLibraries()).libraries
    libraries.value = list
    ensureSelectedLibrary(list.map((l) => l.id))
  } catch {
    // 后端未就绪，保持旧列表
  }
}

/**
 * 视图重建纪元：+1 等价于「把整棵视图树重新挂一遍」。
 *
 * 后端切库是热切换（停旧 watcher → 清缩略图队列 → 关旧 DB → 重开新库 → 扫新库 → 启 watcher），
 * 原先前端靠 location.reload() 对齐——但整页刷新会把设置页一起关掉，用户切完库就"被弹出"，
 * 想接着改另一张卡的配置还得重新点进来。现在改为就地重建，刷新能重置的状态逐一手动重置
 * （见 applyLibrarySwitch），挂到 KeepAlive 的 key 上是为了**连 KeepAlive 缓存一起丢弃**：
 * 只给 <component> 加 key 会把旧 GridView 实例留在缓存里，反复切库会累积 N 份已加载数据。
 */
const libraryEpoch = ref(0)

/**
 * 切库后的前端重建（替代 location.reload）。
 *
 * 刷新页面能重置的东西分四类，缺任何一类都会出现「后端已换库、页面还是旧库」的错位：
 *  ① 路由——详情页 /photo/:id 的 id 属于旧库，切库后大概率不存在 → 先回照片墙
 *  ② 全局 store——assets（月份骨架 + 页缓存）、search（结果集与词）、selection（选中集）
 *  ③ 组件内部状态——GridView 的搜索词/hasSearched、GridScroller 的滚动位置与日期面板，靠 epoch 重建
 *  ④ 顶层快照——顶栏库列表、tasks 的 stats
 *
 * 顺序不能反：先回路由（否则被重建的是详情页），再清 store（否则重建后的 init 会命中旧缓存，
 * 照片墙继续显示旧库），最后 epoch++。
 */
async function applyLibrarySwitch(activeId?: number): Promise<void> {
  // 缩略图 URL 的库作用域与 plib_lib cookie 必须**先**同步：视图马上要重建并开始请求缩略图，
  // 若等 tasks.refresh 回来才更新，这批请求会带旧库 id → 后端按 lib 校验返回 404 → 图裂。
  // 多库运行时（2026-12-17）切库是纯前端视图切换：不调后端接口、不停 watcher/队列。
  if (activeId !== undefined) {
    setSelectedLibrary(activeId)
  } else if (selectedLibraryId.value !== null) {
    setThumbLibrary(selectedLibraryId.value)
  }
  if (route.name === 'detail') {
    await router.replace({ name: 'grid' }).catch(() => {
      // 已在该路由 / 导航被打断：忽略，后续重建照常进行
    })
  }
  // 来源筛选回到「全部」：新库的来源构成未知，沿用旧筛选会让人以为照片没了
  filterStore.reset()
  assetStore.reset()
  searchStore.setQuery('')
  selectionStore.clearSelection()
  libraryEpoch.value += 1
  await Promise.all([refreshLibraries(), tasks.refresh({ force: true })])
}

/** 切库请求在飞时锁住第二次点击：连续快速切库会让两轮重建互相覆盖，界面临时拼出新旧两个库 */
const switchingLibraryId = ref<number | null>(null)

/**
 * 切换激活库（顶栏下拉）：成功后就地重建，不再整页刷新。
 *
 * 点当前库是空操作，必须提前返回：`switchLibrary` 会让后端停旧 watcher、关库、重开、重扫，
 * 用户看到的就是「点了自己这一项，界面又加载了一下」。菜单里当前库带 ✓，本来就是用来
 * 确认「我在哪」的，点它只该关菜单。
 */
async function pickLibrary(id: number): Promise<void> {
  if (switchingLibraryId.value !== null) return
  if (selectedLibraryId.value === id) return
  switchingLibraryId.value = id
  try {
    await applyLibrarySwitch(id)
  } catch (err) {
    syncError.value = err instanceof Error ? err.message : String(err)
    void refreshLibraries()
    void tasks.refresh({ force: true })
  } finally {
    switchingLibraryId.value = null
  }
}

/**
 * 打开「导入进度」：导入弹窗的唯一宿主是设置中心（那边还负责启动前切库确认），
 * 所以这里不能自己再挂一个实例，而是把「请打开该库的导入弹窗」这个请求传给设置页。
 *
 * 用自增 seq 而不是只传 libId：同一个库连点两次时 id 不变，设置页的 watch 就不会再触发；
 * 每次都是新对象则天然可靠。设置页还会处理「库列表尚未加载完」的时序（见其 pendingImportLibId）。
 */
const importRequest = ref<{ libId: number; seq: number } | null>(null)
let importRequestSeq = 0

function openImportProgress(): void {
  const lib = stats.value?.library
  if (!lib) return
  importRequest.value = { libId: lib.id, seq: ++importRequestSeq }
  settingsOpen.value = true
}

/**
 * 关闭设置中心（必须顺手清掉 importRequest）。
 * 不清的话，下次用户手动打开设置页时组件重新挂载、watch 带 immediate 会看到这条旧请求，
 * 一进设置页就莫名其妙弹出导入窗。
 */
function closeSettings(): void {
  settingsOpen.value = false
  importRequest.value = null
}

/**
 * 设置页「新建照片库」：先关设置页再开引导页。
 *
 * 写成函数而不是内联两句（`@new-library="closeSettings(); onboardingOpen = true"`）：
 * Prettier 在 `semi: false` 下会把内联多语句拆成多行并丢掉分号，
 * Vue 模板就变成「两个表达式之间没有分隔符」而编译失败（vite build 当场报错，
 * 但 vue-tsc 不解析模板表达式，所以 typecheck 是绿的）。
 */
function startOnboarding(): void {
  closeSettings()
  onboardingOpen.value = true
}

/** 删除库后的处理：删当前选中库 → 切到剩余第一个库（无则回到引导）；删其他库 → 只更新列表 */
async function onLibraryDeleted(payload: { id: number; wasSelected: boolean }): Promise<void> {
  libraries.value = libraries.value.filter((l) => l.id !== payload.id)
  if (!payload.wasSelected) return
  const next = libraries.value[0]?.id ?? null
  if (next !== null) {
    await applyLibrarySwitch(next)
    return
  }
  setSelectedLibrary(null)
  filterStore.reset()
  assetStore.reset()
  searchStore.setQuery('')
  selectionStore.clearSelection()
  libraryEpoch.value += 1
  onboardingOpen.value = true
  await tasks.refresh({ force: true })
}

/** 打开认证面板（目标库 = stats 当前库 / 设置中心指定库；account 已链接则固定邮箱直接进入认证） */
function openAuth(lib: { id: number; name: string; account?: string | null }): void {
  // 已有 account = 刷新链接：弹窗打开后直接开始认证（免二次点击）；无 account = 新建链接：先输邮箱
  authTarget.value = { id: lib.id, name: lib.name, account: lib.account ?? null, autoStart: !!lib.account }
  authDialogOpen.value = true
}

/**
 * 失败清单的开关留在这里：它的入口在顶栏浮层（「失败 N 项 >」），而清单本身
 * （10 个状态 + 加载/重试/忽略）已抽成 ThumbFailuresDialog。
 */
const failureDialogOpen = ref(false)

/** 是否正在查库列表（防重入，避免 online 连续变化时叠请求） */
const checkingLibraries = ref(false)

/**
 * 首次挂载检查照片库：无任何库 → 打开首次引导。
 *
 * 只在**成功**时置 librariesChecked。旧实现在 finally 里无条件置 true，
 * 于是「先开前端、后开后端」这个常见顺序下，首次请求必然失败、
 * librariesChecked 却已被标成 true，引导页永远不会自动弹出，只能手动新建库。
 * 现在失败保持 false，等 tasks.online 从 false 变 true 时自动重试。
 */
async function checkLibraries(): Promise<void> {
  if (librariesChecked.value || checkingLibraries.value) return
  checkingLibraries.value = true
  try {
    const { libraries: list } = await fetchLibraries()
    libraries.value = list
    onboardingOpen.value = list.length === 0
    // 先建立本浏览器的选中库并写入 plib_lib cookie，随后的 /api/stats 才会指向正确的库
    ensureSelectedLibrary(list.map((l) => l.id))
    librariesChecked.value = true
  } catch {
    // 后端未就绪：保持 false，等 online 变 true 时由下面的 watch 再查
  } finally {
    checkingLibraries.value = false
  }
}

/** 后端就绪（含「先开前端后开后端」的恢复路径）→ 补查一次库列表 */
watch(
  () => tasks.online,
  (isOnline) => {
    if (!isOnline) return
    // 后端恢复：未登录的话先重新认人（可能是登录页停在那里时后端才启动）
    if (!currentUser.value) {
      void boot()
      return
    }
    void checkLibraries()
  },
)

/** 顶栏「新建照片库」：只是打开引导页 */
function openOnboarding(): void {
  onboardingOpen.value = true
}

/** 引导期间是否切换过激活库（R-22）：切库后页面数据仍是旧库，关闭引导要整页刷新 */
let onboardingSwitched = false
function onOnboardingSwitch(): void {
  onboardingSwitched = true
}

function onOnboardingClose(): void {
  onboardingOpen.value = false
  if (onboardingSwitched) {
    // 引导期间选中了别的库 → 主界面数据还是旧库的，整页刷新最稳
    onboardingSwitched = false
    location.reload()
    return
  }
  void refreshLibraries()
  void tasks.refresh({ force: true })
}

/**
 * 认证纪元：认证面板每次结束（成功或关闭）都 +1，设置页 watch 它重拉库列表。
 *
 * 存在的理由：设置页原先只按 /api/stats 的签名刷新，而 stats.library 只含
 * **当前激活库**。在非激活库上完成认证时后端早就改了 auth_status，签名却不变，
 * 卡片会一直显示「未链接」，切库后才恢复（2026-11-03 修复的 bug 就是这条）。
 */
const authEpoch = ref(0)

/** 认证成功：关闭面板并刷新统计（认证状态/库信息） */
function onAuthDone(): void {
  authDialogOpen.value = false
  authEpoch.value++
  void tasks.refresh({ force: true })
}

/** 关闭认证面板：同样要刷新——用户可能在 done 被轮询到之前就关掉了 */
function onAuthClose(): void {
  authDialogOpen.value = false
  authEpoch.value++
  void tasks.refresh({ force: true })
}

/**
 * 统计拉取与轮询调度已全部移交 stores/tasks.ts：
 * 那里统一处理间隔自适应（有任务 1.5s / 空闲 15s / 后台停表）、请求去重、
 * 失败退避；「扫描完成 → 刷新照片墙」由 stores/taskAssetSync 订阅任务快照协调。
 * 本组件只负责生命周期（start/stop）和在动作之后请求一次即时刷新。
 */

/** 详情页删除照片后：强制刷新统计（顶栏计数/体积要立刻反映，不能等下一轮） */
function onAssetsDeleted(): void {
  void tasks.refresh({ force: true })
}

/** 回到照片墙时刷新统计（详情页删除后返回，顶栏计数保持准确） */
watch(
  () => route.name,
  (n) => {
    // 未登录时绝不能拉 /api/stats：全新安装的路由在挂载后会从 undefined 变成 grid，
    // 这一下会触发 401 → plib:unauthorized → onSessionLost 把 session 清成 null，
    // 于是「首次设置」所需的 setupRequired 丢了，首启页被错误地渲染成普通登录页。
    if (!currentUser.value) return
    // 不 force：路由来回切换时复用可能在飞的请求即可
    if (n === 'grid') void tasks.refresh()
  },
)
onMounted(() => {
  window.addEventListener('plib:unauthorized', onSessionLost)
  void boot()
})

/**
 * 启动顺序：先认人，再干活。
 *
 * 未登录时如果照旧 `tasks.start()`，15 秒一轮的 stats 会全部 401，
 * 在登录页背后刷出一串网络错误（用户看不到，但会把「被踢下线」的事件反复触发）。
 */
async function boot(): Promise<void> {
  await loadSession()
  if (!currentUser.value) return
  await checkLibraries()
  // 唯一轮询源启动（内部立刻拉一次，并按状态自适应频率）
  tasks.start()
}
onBeforeUnmount(() => {
  window.clearTimeout(syncErrorTimer)
  window.removeEventListener('plib:unauthorized', onSessionLost)
  stopTaskAssetSync()
  tasks.stop()
})
</script>

<template>
  <!-- 未登录：整页登录页。所有设备一视同仁，没有「本机免登录」 -->
  <LoginView
    v-if="sessionChecked && !currentUser"
    :setup-required="session?.setupRequired === true"
    :setup-defaults="session?.setupDefaults"
    @done="onLoginDone"
  />

  <!-- 认人过程中什么都不渲染：先画主界面会闪一下空照片墙，再被登录页替换，
       看起来像「后端出问题了」 -->
  <div v-else-if="!sessionChecked" class="boot-screen" aria-label="正在连接">
    <span class="spinner" />
  </div>

  <div v-else class="app-shell">
    <!-- 顶栏（阶段 4-4b 抽出为 components/Topbar.vue）。
         管理台并进设置页之后，这里不再需要为 /admin 让位（S4）。 -->
    <Topbar
      :libraries="libraries"
      :switching-library-id="switchingLibraryId"
      :current-user="currentUser"
      @pick-library="pickLibrary"
      @refresh-libraries="refreshLibraries"
      @new-library="openOnboarding"
      @open-settings="settingsOpen = true"
      @open-auth="openAuth"
      @open-import-progress="openImportProgress"
      @open-failures="failureDialogOpen = true"
      @open-password="passwordOpen = true"
      @logout="doLogout"
      @error="syncError = $event"
    />

    <!-- 初始密码提示条：升级安装仍在使用旧版初始口令时显示。
         做法与 .top-error 一样是 fixed 浮层、不参与布局流——做成流内横幅会把
         .view-host 压矮，触发 GridScroller 的 ResizeObserver 重算行高，照片墙会抖。
         可关闭：本机家用场景下主人可能就是不打算改，一直挂着只会变成噪音 -->
    <Transition name="toast">
      <div v-if="showInitialPasswordHint" class="initial-pwd-bar" role="status">
        <span class="initial-pwd-text"> 你仍在使用旧版初始口令，建议立即修改。 </span>
        <button class="initial-pwd-action" type="button" @click="passwordOpen = true">去修改</button>
        <button
          class="initial-pwd-close"
          type="button"
          aria-label="关闭提示"
          @click="initialPasswordHintDismissed = true"
        >
          ×
        </button>
      </div>
    </Transition>

    <!-- 操作失败提示（R-30）：同步中切库 / 启动同步被拒等后端文案在这里显示。
         固定定位浮层，不参与布局流——若做成顶栏下方的流内元素会把 .view-host 压矮，
         进而触发 GridScroller 的 ResizeObserver 重算行高/总高，照片墙会莫名抖一下。
         8 秒后自动消失，悬停暂停计时，也可点 × 立即关闭 -->
    <Transition name="toast">
      <div
        v-if="syncError"
        class="top-error"
        role="alert"
        @mouseenter="holdSyncError"
        @mouseleave="resumeSyncError"
      >
        <span class="top-error-dot" aria-hidden="true" />
        <span class="top-error-text">{{ syncError }}</span>
        <button class="top-error-close" type="button" aria-label="关闭提示" @click="syncError = ''">×</button>
      </div>
    </Transition>

    <!-- 路由出口：KeepAlive 仅缓存照片墙（返回详情页时保留滚动位置/已加载数据/搜索态），
         详情页不缓存（大图 DOM 无需常驻） -->
    <main class="view-host">
      <RouterView v-slot="{ Component }">
        <KeepAlive :include="['GridView']" :key="libraryEpoch">
          <component :is="Component" @deleted="onAssetsDeleted" @logout="doLogout" />
        </KeepAlive>
      </RouterView>
    </main>

    <!-- 全局通知层：fixed 浮在顶栏下方，不参与布局（否则会压矮 .view-host 触发照片墙重算） -->
    <ToastHost />

    <!-- 预览图失败清单：入口在顶栏「资源状态」浮层里 -->
    <ThumbFailuresDialog
      v-if="failureDialogOpen"
      @close="failureDialogOpen = false"
      @changed="tasks.refresh({ force: true })"
    />

    <!-- P0：无照片库时首次引导 / 手动新建照片库 -->
    <OnboardingView v-if="onboardingOpen" @close="onOnboardingClose" @switched="onOnboardingSwitch" />

    <!-- P0：iCloud 认证面板（首次链接 / cookie 过期重新链接 / 设置中心重新链接） -->
    <AuthDialog
      v-if="authDialogOpen && authTarget"
      :library-id="authTarget.id"
      :library-name="authTarget.name"
      :account="authTarget.account"
      :auto-start="authTarget.autoStart"
      @done="onAuthDone"
      @close="onAuthClose"
    />

    <!-- P0：设置中心（照片库管理 / 云端对齐检查 / 云端空间释放 / 用户与照片库 / 关于）。
         管理台在 2026-12-14 并进这里成为第五个导航页（S4），不再有 /admin 路由：
         它和其余四页共享同一件事——这台机器上有哪些账号、各自的库是什么样，
         为了它多养一条路由与一套页面骨架，换来的只是「打开时照片墙被整页替换」。
         `current-user` 只用来决定侧栏那一项显不显示，权限判断在后端。 -->
    <SettingsView
      v-if="settingsOpen"
      :current-user="currentUser"
      :auth-epoch="authEpoch"
      :library-epoch="libraryEpoch"
      :import-request="importRequest"
      @close="closeSettings"
      @open-auth="openAuth"
      @new-library="startOnboarding"
      @library-deleted="onLibraryDeleted"
      @library-switched="applyLibrarySwitch($event.id)"
    />

    <!-- 修改自己的密码（顶栏用户菜单入口）。改完当前会话保留，其它设备失效 -->
    <ChangePasswordDialog v-if="passwordOpen" @done="onPasswordChanged" @close="passwordOpen = false" />
  </div>
</template>

<style scoped>
/* 认人过程中的空屏：只有一个小转圈，避免先画一个空照片墙再被登录页替换 */
.boot-screen {
  display: grid;
  min-height: 100dvh;
  place-items: center;
  background: var(--bg-page);
}
/* 空屏也要转圈：与顶栏各自一份（scoped 不穿透，代价是十几行） */
.spinner {
  display: inline-block;
  width: 13px;
  height: 13px;
  border: 2px solid color-mix(in srgb, currentColor 22%, transparent);
  border-top-color: currentColor;
  border-radius: 50%;
  animation: resource-spin 0.8s linear infinite;
}
@keyframes resource-spin {
  to {
    transform: rotate(360deg);
  }
}

.app-shell {
  display: flex;
  flex-direction: column;
  height: 100%;
}

.top-error {
  position: fixed;
  top: 56px; /* 顶栏 44px + 12px 呼吸间距 */
  left: 50%;
  transform: translateX(-50%);
  z-index: 50;
  display: flex;
  align-items: center;
  gap: 8px;
  max-width: min(620px, calc(100vw - 24px));
  padding: 9px 10px 9px 14px;
  border: 1px solid color-mix(in srgb, var(--danger) 30%, transparent);
  border-radius: 10px;
  /* 兜底：不支持 color-mix 的浏览器直接用顶栏底色，仍可读 */
  background: var(--bg-topbar);
  background: color-mix(in srgb, var(--bg-topbar) 92%, var(--danger) 8%);
  box-shadow: var(--shadow);
  backdrop-filter: blur(16px);
  -webkit-backdrop-filter: blur(16px);
  color: var(--danger);
  font-size: 12px;
  line-height: 1.5;
}
/* 进出场动画：上方 6px 滑入/滑出 + 淡入淡出。
   注意 transform 必须带上 -50% 维持水平居中，否则动画期间会跳到左边 */
.toast-enter-active,
.toast-leave-active {
  transition:
    opacity 0.18s ease,
    transform 0.18s ease;
}
.toast-enter-from,
.toast-leave-to {
  opacity: 0;
  transform: translate(-50%, -6px);
}
.top-error-dot {
  flex-shrink: 0;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
}
.top-error-text {
  flex: 1;
  min-width: 0;
  word-break: break-word;
}
.top-error-close {
  flex-shrink: 0;
  padding: 0 2px;
  border: 0;
  background: transparent;
  color: currentColor;
  font-size: 15px;
  line-height: 1;
  cursor: pointer;
  opacity: 0.7;
}
.top-error-close:hover {
  opacity: 1;
}
.top-error-close:focus-visible,
.initial-pwd-close:focus-visible,
.initial-pwd-action:focus-visible {
  outline: 2px solid var(--accent-strong);
  outline-offset: 2px;
  border-radius: 4px;
}

.view-host {
  flex: 1;
  min-height: 0;
  position: relative;
}

/* 初始密码提示条：与 .top-error 同层同位置（两者不会同时出现——
   错误提示是同步/切库失败，与「还没改密码」无关）。
   用琥珀色而不是红色：这不是错误，是建议 */
.initial-pwd-bar {
  position: fixed;
  top: 56px; /* 顶栏 44px + 12px 呼吸间距 */
  left: 50%;
  transform: translateX(-50%);
  z-index: 50;
  display: flex;
  align-items: center;
  gap: 10px;
  max-width: min(620px, calc(100vw - 24px));
  padding: 8px 10px 8px 14px;
  border: 1px solid var(--warn-border);
  border-radius: 10px;
  background: var(--bg-topbar);
  background: color-mix(in srgb, var(--bg-topbar) 92%, var(--warn) 8%);
  box-shadow: var(--shadow);
  backdrop-filter: blur(16px);
  -webkit-backdrop-filter: blur(16px);
  color: var(--warn);
  font-size: 12px;
  line-height: 1.5;
}

.initial-pwd-text {
  flex: 1;
  min-width: 0;
  word-break: break-word;
}

.initial-pwd-action {
  flex-shrink: 0;
  height: 24px;
  padding: 0 10px;
  border: 1px solid currentColor;
  border-radius: 7px;
  background: transparent;
  color: inherit;
  font-size: 11px;
  font-family: inherit;
  cursor: pointer;
  opacity: 0.9;
}

.initial-pwd-action:hover {
  background: color-mix(in srgb, var(--warn) 12%, transparent);
}

.initial-pwd-close {
  flex-shrink: 0;
  padding: 0 2px;
  border: 0;
  background: transparent;
  color: inherit;
  font-size: 15px;
  line-height: 1;
  cursor: pointer;
  opacity: 0.7;
}

.initial-pwd-close:hover {
  opacity: 1;
}

@media (prefers-reduced-motion: reduce) {
  .spinner {
    animation: none;
  }
  .toast-enter-active,
  .toast-leave-active {
    transition: none;
  }
}
</style>
