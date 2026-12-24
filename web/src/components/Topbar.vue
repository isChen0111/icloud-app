<script setup lang="ts">
/**
 * 顶栏（阶段 4-4b 第二步）
 *
 * 它由两块组成：①「资源状态」浮层——把 stats 与任务状态翻译成人话，可展开看同步 /
 * 导入 / 扫描 / 预览图的逐项进度；②右上角入口——库切换下拉、账号菜单、
 * 设置齿轮。
 *
 * 为什么能整个搬出来：顶栏与 App 之间只有 8 个方向的交互（见 emit），没有一个需要
 * 双向绑定。反过来说，凡是需要「App 才知道」的东西都留在了 App：
 *   - `libraries` 与 `currentUser` 由 App 传入（库列表是切库 / 建的唯一真相）
 *   - 切库、建库、开设置、开认证、开导入弹窗、开失败清单 → emit 出去由 App 执行
 *   - 失败文案不在这里渲染：`.top-error` 浮层用的是 App 的 `syncError`，
 *     这里只把消息 `emit('error', msg)` 出去（空串表示清除）
 *
 * 状态描述派生一律来自 `composables/useTopbarStatus.ts`（那边的 27 例 vitest 就是
 * 为这个组件的行为定的口径）；这里只留**交互状态**：浮层开合、下拉开合、同步按钮的
 * 两段式选择、叫停是否在飞。
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { cancelAllTasks } from '../api/client'
import { toast } from '../stores/toast'
import { useTaskStore } from '../stores/tasks'
import { selectedLibraryId } from '../stores/librarySelection'
import { useTopbarStatus } from '../composables/useTopbarStatus'
import { useSuspectedDuplicates } from '../composables/useSuspectedDuplicates'
import type { LibraryInfo, SessionUser } from '../types'
import SyncButton from './SyncButton.vue'

const props = defineProps<{
  /** 库切换下拉的数据源（App 持有，切库/删库后由 App 更新） */
  libraries: LibraryInfo[]
  /** 正在切换的目标库 id（null = 没在切）：切换期间禁用下拉，防连续点击互相覆盖 */
  switchingLibraryId: number | null
  /** 当前账号：只用来决定用户菜单里显示什么、「管理账号」显不显示（真正的权限在后端） */
  currentUser: SessionUser | null
}>()

const emit = defineEmits<{
  'pick-library': [id: number]
  'refresh-libraries': []
  'new-library': []
  'open-settings': []
  'open-auth': [lib: { id: number; name: string; account: string | null }]
  'open-import-progress': []
  'open-failures': []
  /** 用户菜单里的「修改密码」（弹窗宿主在 App） */
  'open-password': []
  /** 用户菜单里的「退出登录」（App 清会话并回登录页） */
  logout: []
  /** 顶栏发起的动作失败：App 写进 syncError 由浮层显示；空串 = 清除 */
  error: [message: string]
}>()

const tasks = useTaskStore()

const {
  stats,
  numberFormat,
  photoCount,
  videoCount,
  landingBusy,
  importState,
  importPercent,
  importScanning,
  importCancelling,
  importPhaseText,
  importCountText,
  importCanCancel,
  statusSummary,
  statusTone,
  scanPhase,
  scanTitle,
  scanHint,
  scanIconTone,
  thumbPhase,
  thumbnailPercent,
  thumbTitle,
  thumbHint,
  thumbnailIconTone,
  headingTitle,
  syncRunning,
  syncRowTitle,
  syncLocked,
  syncLockHint,
  syncResumable,
  syncDisplayText,
  syncStatusClass,
  authNeedsLink,
  authActionText,
  runningTask,
} = useTopbarStatus()

/**
 * 疑似重复提示（3.5-15 的可见性补丁）：扫描收尾后若发现候选，在状态行末尾挂一条
 * 「疑似重复 N 项 · 查看」。为什么不在照片墙弹 toast：候选会一直在，toast 三秒就没了，
 * 用户回头找不到入口；这条是可点、可忽略、且不占主区的。
 */
const { count: dupCount, visible: dupVisible, dismiss: dismissDup } = useSuspectedDuplicates()

/** 资源状态浮层开合 */
const statusDetailsOpen = ref(false)
/** 浮层锚点：外点关闭要判断「点的是不是浮层内部」 */
const statusRoot = ref<HTMLElement | null>(null)
/** 右上角库切换下拉 */
const libMenuOpen = ref(false)
/** 右上角用户菜单（头像 ▾） */
const userMenuOpen = ref(false)
const userMenuRoot = ref<HTMLElement | null>(null)
/** 同步按钮的两段式：null=未选，full/inc=已选待执行（菜单开合在 SyncButton 内部） */
const syncPick = ref<'full' | 'inc' | null>(null)
/** 叫停请求在飞（防连点） */
const stoppingAll = ref(false)

/* ---------------- 用户菜单：只决定入口显不显示，权限在后端 ---------------- */

/** 显示用的名字：昵称优先，没有就退回登录账号 */
const userLabel = computed(() => props.currentUser?.nickname || props.currentUser?.username || '')

function toggleUserMenu(): void {
  userMenuOpen.value = !userMenuOpen.value
}

function openPassword(): void {
  userMenuOpen.value = false
  emit('open-password')
}

function doLogout(): void {
  userMenuOpen.value = false
  emit('logout')
}

function closeUserMenuOnOutsideClick(): void {
  userMenuOpen.value = false
}

/* ---------------- 入口动作：本地关 UI，真正的活交给 App ---------------- */

/** 当前库名与菜单 ✓ 同源（libraries + 本浏览器选中库），避免切换过程中两侧不一致 */
const currentLibraryName = computed(
  () =>
    props.libraries.find((l) => l.id === selectedLibraryId.value)?.name ??
    stats.value?.library?.name ??
    '照片库',
)
const switchingLibrary = computed(() => props.switchingLibraryId !== null)

function toggleLibMenu(): void {
  if (switchingLibrary.value) return
  libMenuOpen.value = !libMenuOpen.value
  // 每次展开都重拉：别处（设置中心导入、另一台设备切库）可能已经改过库列表
  if (libMenuOpen.value) emit('refresh-libraries')
}

function chooseLibrary(id: number): void {
  if (switchingLibrary.value) return
  libMenuOpen.value = false
  emit('pick-library', id)
}

function startNewLibrary(): void {
  libMenuOpen.value = false
  emit('new-library')
}

/** 「继续登录 / 重新登录」出口：目标库就是 stats 里的当前库 */
function linkAccount(): void {
  const lib = stats.value?.library
  if (!lib) return
  emit('open-auth', { id: lib.id, name: lib.name, account: lib.account })
}

/** 打开导入进度：弹窗宿主在设置中心，这里只把请求转出去 */
function openImportProgress(): void {
  statusDetailsOpen.value = false
  emit('open-import-progress')
}

/** 打开失败清单：关掉浮层，弹窗自己负责加载（见 ThumbFailuresDialog.vue） */
function openFailureDialog(): void {
  statusDetailsOpen.value = false
  emit('open-failures')
}

/* ---------------- 同步 / 导入 / 叫停：会发请求的那几个 ---------------- */

/** 选择全量/增量后进入「执行」态 */
function pickSync(kind: 'full' | 'inc'): void {
  syncPick.value = kind
  emit('error', '')
}

/** 执行同步（picked 态点击） */
async function runSync(): Promise<void> {
  const lib = stats.value?.library
  const kind = syncPick.value ?? 'full'
  if (!lib) return
  try {
    // store 内部把返回的状态直接写回快照，按钮立刻进「取消」态，无需再拉一次
    await tasks.startSync(lib.id, kind)
    syncPick.value = null
    emit('error', '')
  } catch (err) {
    emit('error', err instanceof Error ? err.message : String(err))
  }
}

/** 中断后恢复：文案统一「继续拉取」，内部默认全量补漏，避免把全量/增量概念抛给用户 */
async function resumeSync(): Promise<void> {
  const lib = stats.value?.library
  if (!lib) return
  try {
    await tasks.startSync(lib.id, 'full')
    syncPick.value = null
    emit('error', '')
  } catch (err) {
    emit('error', err instanceof Error ? err.message : String(err))
  }
}

/** 取消同步（running 态点击） */
async function cancelSyncRun(): Promise<void> {
  const lib = stats.value?.library
  if (!lib) return
  try {
    await tasks.cancelSync(lib.id)
    emit('error', '')
  } catch (err) {
    emit('error', err instanceof Error ? err.message : String(err))
  }
}

/**
 * 取消导入（与导入弹窗里的取消是同一个接口，返回「已取消但未收尾」的中间态）。
 *
 * 优先用任务自己记录的库：接口按 /libraries/:id/import 校验激活库，用错库会 409。
 */
async function cancelImportRun(): Promise<void> {
  const libId = importState.value?.libraryId || stats.value?.library?.id
  if (!libId) return
  try {
    await tasks.cancelImport(libId)
  } catch (err) {
    emit('error', err instanceof Error ? err.message : String(err))
  }
}

/**
 * 一键叫停（阶段 3-9 的前端入口）。
 *
 * 文案直接用后端 `message`：它已经把「叫停了哪几个 / 哪个停不下来 / 为什么」
 * 拼好。三类结果对应三种强度：真叫停了 → success；只在跑停不下来的 → warn；
 * 本来就空闲 → info（不算失败，用户可能只是拿它当「现在到底忙不忙」的探针）。
 */
async function stopAllTasks(): Promise<void> {
  if (stoppingAll.value) return
  stoppingAll.value = true
  try {
    const res = await cancelAllTasks()
    if (res.cancelled.length > 0) toast.success(res.message)
    else if (res.notCancellable.length > 0) toast.warn(res.message)
    else toast.info(res.message)
    // 取消是同步生效的（后端写完状态才返回），补拉一次让顶栏立刻回空闲
    void tasks.refresh({ force: true })
  } catch (err) {
    toast.error(err instanceof Error ? err.message : String(err))
  } finally {
    stoppingAll.value = false
  }
}

/* ---------------- 浮层的外点 / Esc 关闭 ---------------- */

function closeStatusDetailsOnOutsideClick(event: PointerEvent): void {
  if (event.target instanceof Node && !statusRoot.value?.contains(event.target)) {
    statusDetailsOpen.value = false
  }
}

function closeStatusDetailsOnEscape(event: KeyboardEvent): void {
  // 弹窗打开时这里收不到 Esc：ModalShell 已在 window 捕获阶段响应并 stopImmediatePropagation
  if (event.key === 'Escape') statusDetailsOpen.value = false
}

onMounted(() => {
  document.addEventListener('pointerdown', closeStatusDetailsOnOutsideClick)
  document.addEventListener('pointerdown', closeUserMenuOnOutsideClick)
  document.addEventListener('keydown', closeStatusDetailsOnEscape)
})

onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', closeStatusDetailsOnOutsideClick)
  document.removeEventListener('pointerdown', closeUserMenuOnOutsideClick)
  document.removeEventListener('keydown', closeStatusDetailsOnEscape)
})
</script>

<template>
  <header class="topbar">
    <span class="brand">iCloud 本地库</span>
    <div ref="statusRoot" class="resource-status" @pointerdown.stop>
      <button
        class="status-trigger"
        :class="`tone-${statusTone}`"
        type="button"
        aria-controls="resource-status-details"
        :aria-expanded="statusDetailsOpen"
        @click="statusDetailsOpen = !statusDetailsOpen"
      >
        <span class="status-icon" aria-hidden="true">
          <span v-if="statusTone === 'active' || statusTone === 'idle'" class="spinner" />
          <svg v-else-if="statusTone === 'error' || statusTone === 'warning'" viewBox="0 0 16 16">
            <path d="M8 1.5 15 14H1L8 1.5Z" />
            <path d="M8 5.2v4.2M8 11.7v.1" class="icon-cutout" />
          </svg>
          <svg v-else viewBox="0 0 16 16">
            <path d="m3.1 8.1 3.1 3.1 6.7-6.7" />
          </svg>
        </span>
        <span class="status-summary">{{ statusSummary }}</span>
        <svg
          class="status-chevron"
          :class="{ expanded: statusDetailsOpen }"
          viewBox="0 0 12 12"
          aria-hidden="true"
        >
          <path d="m3 4.5 3 3 3-3" />
        </svg>
      </button>
      <span class="status-divider" aria-hidden="true" />
      <span v-if="stats" class="stat asset-counts">
        <b>{{ numberFormat.format(photoCount) }}</b> 张照片 ·
        <b>{{ numberFormat.format(videoCount) }}</b> 个视频
      </span>
      <span v-else class="stat warn">等待后端启动…</span>

      <!-- 有候选才出现；「查看」进设置页，「×」只压掉本轮 -->
      <span v-if="dupVisible" class="stat dup-hint">
        <button class="dup-hint-main" type="button" title="进设置页逐项确认" @click="emit('open-settings')">
          疑似重复 <b>{{ dupCount }}</b> 项 · 查看
        </button>
        <button class="dup-hint-x" type="button" aria-label="先不处理" title="先不处理" @click="dismissDup">
          ×
        </button>
      </span>

      <section
        v-if="statusDetailsOpen"
        id="resource-status-details"
        class="status-popover"
        role="region"
        aria-label="资源状态详情"
      >
        <div class="popover-heading">
          <span class="popover-icon tone-neutral" aria-hidden="true">
            <svg viewBox="0 0 16 16">
              <rect x="2" y="2.5" width="12" height="9" rx="1.6" />
              <path d="M5 13.5h6M8 11.5v2" />
            </svg>
          </span>
          <div class="heading-copy">
            <strong>{{ headingTitle }}</strong>
            <!-- P0 同步按钮区（共享组件 SyncButton：主界面/设置中心视觉与状态机完全一致） -->
            <div style="position: relative; margin-top: 7px">
              <SyncButton
                :busy="syncRunning"
                :finalizing="stats?.sync.phase === 'finalizing'"
                :picked="syncPick"
                :locked="syncLocked"
                :locked-hint="syncLockHint"
                :resume="syncResumable"
                @pick="pickSync"
                @run="runSync"
                @cancel="cancelSyncRun"
                @resume="resumeSync"
              />
            </div>
            <!-- 状态/提示行：按钮下方独立一行。颜色信号走前置小圆点，文字保持中性灰。
                   同步进行中隐藏这里——进度与计数由下面新增的同步行承担，否则同一句话出现两遍 -->
            <div v-if="!syncRunning || authNeedsLink" class="sync-meta">
              <span v-if="syncDisplayText" class="sync-note" :class="syncStatusClass">
                <i class="sync-dot" aria-hidden="true" />
                {{ syncDisplayText }}
              </span>
              <!-- 同步按钮被锁时，这里就是出口：未完登录 → 「继续登录」，过期 → 「重新登录」。
                     纯本地库不出现这个按钮（authNeedsLink），以前统一写「需要重新链接」，
                     对从未登录过的库是错的措辞，对纯本地库更是凭空多一个「差一步」的暗示 -->
              <button
                v-if="authNeedsLink && stats?.library"
                class="relink-btn"
                type="button"
                @click="linkAccount"
              >
                {{ authActionText }}
              </button>
            </div>
          </div>
          <div v-if="stats" class="popover-count-area">
            <div class="popover-counts">
              <b>{{ numberFormat.format(photoCount) }}</b> 张照片<br />
              <b>{{ numberFormat.format(videoCount) }}</b> 个视频
            </div>
            <button
              class="count-info"
              type="button"
              aria-label="照片和视频数量口径说明"
              data-tooltip="照片数包含普通照片和实况照片；视频数不含实况照片附带的视频片段。"
            >
              !
            </button>
          </div>
        </div>

        <!-- 导入行：只在导入进行中出现。关掉导入弹窗后，这里是进度与取消的唯一出口
             （顶栏摘要只有一句文案，看不出共多少、还剩多少） -->
        <template v-if="tasks.importBusy">
          <div class="status-row import-row">
            <span class="row-icon tone-active" aria-hidden="true">
              <svg viewBox="0 0 16 16">
                <path d="M8 2.6v7" />
                <path d="m5.2 6.9 2.8 2.8 2.8-2.8" />
                <path d="M3 11.4v1.4a.8.8 0 0 0 .8.8h8.4a.8.8 0 0 0 .8-.8v-1.4" />
              </svg>
            </span>
            <span class="row-copy">
              <strong>{{ importPhaseText }}</strong>
              <small>{{ importCountText }}</small>
            </span>
            <span class="row-value">
              <span class="spinner" />
              {{ importScanning ? '入库中' : importPercent === null ? '准备中' : `${importPercent}%` }}
            </span>
          </div>
          <div
            v-if="importPercent !== null && !importScanning"
            class="progress-track"
            role="progressbar"
            :aria-valuenow="importPercent"
            aria-valuemin="0"
            aria-valuemax="100"
          >
            <span :style="{ width: `${importPercent}%` }" />
          </div>
          <div class="import-row-actions">
            <button class="row-action" type="button" @click="openImportProgress">查看导入详情 ›</button>
            <button v-if="importCanCancel" class="row-action danger" type="button" @click="cancelImportRun">
              取消导入
            </button>
            <span v-else-if="importCancelling" class="row-action muted">正在取消…</span>
            <span v-else-if="importScanning" class="row-action muted">入库阶段不可取消</span>
          </div>
        </template>

        <!-- 同步行：与导入行同构。不画进度条 —— icloudpd 不报总数，硬算百分比是假的；
             这里只回答「还在进」+「进了多少」。`downloaded` 后端一直在更新，
             以前却没有任何地方展示它 -->
        <div v-if="syncRunning" class="status-row sync-row">
          <span class="row-icon tone-active" aria-hidden="true">
            <svg viewBox="0 0 16 16">
              <path d="M4.6 11.4a2.7 2.7 0 0 1-.5-5.3A3.7 3.7 0 0 1 11.4 5.7a2.3 2.3 0 0 1-.3 5.7" />
              <path d="M8 6.6v4.8M6.2 9.8 8 11.6l1.8-1.8" />
            </svg>
          </span>
          <span class="row-copy">
            <strong>{{ syncRowTitle }}</strong>
            <small>{{ syncDisplayText }}</small>
          </span>
          <span class="row-value">
            <span class="spinner" />
            已下载 {{ numberFormat.format(stats?.sync.downloaded ?? 0) }} 项
          </span>
        </div>

        <div class="status-row">
          <span class="row-icon" :class="`tone-${scanIconTone}`" aria-hidden="true">
            <svg viewBox="0 0 16 16">
              <rect x="2" y="3" width="9" height="7" rx="1.3" />
              <path d="M5 12.5h8.5a.5.5 0 0 0 .5-.5V6.5" />
              <circle cx="5" cy="5.7" r=".8" />
              <path d="m3 9 2.2-2 1.5 1.2 1.6-1.5 1.7 1.6" />
            </svg>
          </span>
          <span class="row-copy">
            <strong>{{ scanTitle }}</strong>
            <small>{{ scanHint }}</small>
          </span>
          <span class="row-value">
            <template v-if="scanPhase === 'scanning'">
              <span class="spinner" />
              <template v-if="(stats?.scan.totalFiles ?? 0) > 0">
                {{ numberFormat.format(stats?.scan.scannedFiles ?? 0) }} /
                {{ numberFormat.format(stats?.scan.totalFiles ?? 0) }} 个文件
              </template>
              <template v-else>正在遍历目录…</template>
            </template>
            <!-- 落库中：这一格回答用户真正关心的问题——「现在能看多少张」。
                 不新增元素，就用原本写「待开始」的位置。口径是 assets 表行数
                 （照片+视频+实况），所以用「项」而不是「张」，否则含视频时会低报 -->
            <template v-else-if="scanPhase === 'waiting'">
              <span class="spinner" />
              已入库 {{ numberFormat.format(stats?.assets ?? 0) }} 项
            </template>
            <template v-else-if="scanPhase === 'error'">未完成</template>
            <template v-else-if="scanPhase === 'idle'">等待启动</template>
            <template v-else>
              <svg class="row-check" viewBox="0 0 16 16" aria-hidden="true">
                <path d="m3.1 8.1 3.1 3.1 6.7-6.7" />
              </svg>
              完成
            </template>
          </span>
        </div>

        <div class="status-row thumbnail-row">
          <span class="row-icon" :class="`tone-${thumbnailIconTone}`" aria-hidden="true">
            <svg viewBox="0 0 16 16">
              <rect x="2.5" y="2.5" width="11" height="11" rx="1.8" />
              <circle cx="6" cy="6" r="1.15" />
              <path d="m3.5 11 3-3 2.1 2 1.5-1.5 2.4 2.5" />
            </svg>
          </span>
          <span class="row-copy">
            <strong>{{ thumbTitle }}</strong>
            <small>{{ thumbHint }}</small>
          </span>
          <span class="row-value">
            <template v-if="thumbPhase === 'scanning'"> 扫描后统计 </template>
            <template v-else-if="thumbPhase === 'preparing'">
              <span class="spinner" />
              {{ thumbnailPercent }}%
            </template>
            <template v-else-if="thumbPhase === 'failed'">
              <span class="row-warning-dot" />
              需处理
            </template>
            <template v-else-if="thumbPhase === 'ready'">
              <svg class="row-check" viewBox="0 0 16 16" aria-hidden="true">
                <path d="m3.1 8.1 3.1 3.1 6.7-6.7" />
              </svg>
              完成
            </template>
            <template v-else>{{ landingBusy ? '等待入库' : '无需处理' }}</template>
          </span>
        </div>
        <template v-if="thumbPhase !== 'scanning' && stats && stats.thumbnails.total > 0">
          <div
            class="progress-track"
            role="progressbar"
            :aria-valuenow="thumbnailPercent"
            aria-valuemin="0"
            aria-valuemax="100"
          >
            <span :style="{ width: `${thumbnailPercent}%` }" />
          </div>
          <div class="thumbnail-stats">
            <span
              >已处理
              <b
                >{{ numberFormat.format(stats.thumbnails.processed) }} /
                {{ numberFormat.format(stats.thumbnails.total) }}</b
              ></span
            >
            <span
              >已生成 <b>{{ numberFormat.format(stats.thumbnails.completed) }}</b></span
            >
            <span
              >待处理 <b>{{ numberFormat.format(stats.thumbnails.pending) }}</b></span
            >
            <!-- F-07 系列三态：有未忽略失败 →「失败 N 项 >」；无失败但有忽略项 →「已忽略 N 项 >」；都没有 →「失败 0」。
                 入口常驻保证忽略项始终可查看/取消忽略（否则 failed=0 时按钮消失，用户找不到忽略清单）。 -->
            <button
              v-if="stats.thumbnails.failed > 0"
              class="failure-link"
              type="button"
              @click="openFailureDialog"
            >
              失败 <b>{{ numberFormat.format(stats.thumbnails.failed) }}</b> 项 ›
            </button>
            <button
              v-else-if="stats.ignoredThumbnails > 0"
              class="failure-link"
              type="button"
              @click="openFailureDialog"
            >
              已忽略 <b>{{ numberFormat.format(stats.ignoredThumbnails) }}</b> 项 ›
            </button>
            <span v-else>失败 <b>0</b></span>
          </div>
        </template>

        <!-- F-02 队列指标：快速滚动/诊断用，只读展示，不影响任何逻辑；2026-12-17 按要求隐藏（保留实现，恢复时去掉 v-show="false"） -->
        <div v-if="stats?.thumbQueueMetrics" v-show="false" class="queue-metrics">
          <span
            >运行 <b>{{ stats.thumbQueueMetrics.running }}</b></span
          >
          <span
            >交互运行 <b>{{ stats.thumbQueueMetrics.interactiveRunning }}</b></span
          >
          <span
            >交互等待 <b>{{ stats.thumbQueueMetrics.interactiveWaiting }}</b></span
          >
          <span
            >已跳过 <b>{{ stats.thumbQueueMetrics.cancelled }}</b></span
          >
          <button
            class="count-info"
            type="button"
            aria-label="队列指标口径说明"
            data-tooltip="队列 = 缩略图生成任务；交互 = 浏览中照片的生成请求（交互运行/等待越多，说明当前浏览加载越忙）；已跳过 = 客户端断开被拦下的请求（快速滚动离屏），不会进入失败清单。"
          >
            !
          </button>
        </div>

        <!-- 一键叫停：只在有长任务在跑时出现。
             空闲时摆一颗「全部停止」等于在问用户「你要停什么」，是噪音；
             而在跑的时候，用户想说的往往是「都停下来，我要合盖走人」，
             不该还要先分辨自己是同步、导入还是迁移。 -->
        <div v-if="runningTask" class="stop-all-row">
          <span class="stop-all-hint">一次停掉同步、导入、对齐检查与视频迁移（扫描需等本轮结束）</span>
          <button class="row-action danger" type="button" :disabled="stoppingAll" @click="stopAllTasks">
            {{ stoppingAll ? '正在停止…' : '全部停止' }}
          </button>
        </div>

        <!-- 设计稿调整：库信息 / 新建照片库入口移至右上角下拉 + 设置中心，同步下拉不再展示 -->
      </section>
    </div>

    <span class="spacer" />

    <!-- P0 设计稿 §3：右上角库切换下拉（当前库名 ▾；切库 = 就地重建视图，不刷新整页） -->
    <div class="lib-menu-wrap">
      <button
        class="lib-trigger"
        type="button"
        :aria-expanded="libMenuOpen"
        :disabled="switchingLibrary"
        :title="switchingLibrary ? '正在切换照片库…' : currentLibraryName"
        @click="toggleLibMenu"
      >
        <span class="lib-trigger-name">{{ switchingLibrary ? '切换中…' : currentLibraryName }}</span>
        <svg class="chev" :class="{ open: libMenuOpen }" viewBox="0 0 12 12" aria-hidden="true">
          <path d="m3 4.5 3 3 3-3" />
        </svg>
      </button>
      <div v-if="libMenuOpen" class="lib-menu" role="menu">
        <div class="lib-menu-label">照片库</div>
        <button
          v-for="lib in libraries"
          :key="lib.id"
          class="lib-item"
          :class="{ current: lib.id === selectedLibraryId, switching: switchingLibraryId === lib.id }"
          type="button"
          role="menuitem"
          :disabled="switchingLibrary"
          @click="chooseLibrary(lib.id)"
        >
          <span v-if="lib.id === selectedLibraryId" class="lib-check" aria-hidden="true">✓</span>
          <span class="lib-item-name">{{ switchingLibraryId === lib.id ? '切换中…' : lib.name }}</span>
        </button>
        <div class="lib-menu-sep" aria-hidden="true" />
        <button class="lib-item new" type="button" role="menuitem" @click="startNewLibrary">
          <span class="lib-plus" aria-hidden="true">+</span>
          新建照片库
        </button>
      </div>
    </div>

    <!-- 用户菜单：头像 + 昵称。管理台入口收进来（仅超管可见；前端只决定显不显示，
         真正的权限在后端——非超管调 /api/users 一律 403） -->
    <div ref="userMenuRoot" class="user-menu-wrap" @pointerdown.stop>
      <button
        class="user-trigger"
        type="button"
        :aria-expanded="userMenuOpen"
        :title="userLabel"
        @click="toggleUserMenu"
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <circle cx="12" cy="8.2" r="3.4" stroke="currentColor" stroke-width="1.8" />
          <path
            d="M4.8 19.5c.7-3.4 3.6-5.3 7.2-5.3s6.5 1.9 7.2 5.3"
            stroke="currentColor"
            stroke-width="1.8"
            stroke-linecap="round"
          />
        </svg>
      </button>
      <div v-if="userMenuOpen" class="user-menu" role="menu">
        <div class="user-menu-head">
          <span class="user-menu-name">{{ userLabel }}</span>
          <span class="user-menu-account">{{ currentUser?.username }}</span>
        </div>
        <div class="user-menu-sep" aria-hidden="true" />
        <!-- 管理账号的入口在「设置 › 用户与照片库」（S4 并进去了）。
             这里不再留一个直达项：同一个页面有两个入口，改一处忘另一处
             就会出现「菜单还在、页面已经不在」的死链接。 -->
        <button class="user-menu-item" type="button" role="menuitem" @click="openPassword">修改密码</button>
        <div class="user-menu-sep" aria-hidden="true" />
        <button class="user-menu-item danger" type="button" role="menuitem" @click="doLogout">
          退出登录
        </button>
      </div>
    </div>

    <!-- P0 设计稿 §3/§4：设置中心入口（齿轮） -->
    <button class="icon-btn" :title="'设置'" type="button" @click="emit('open-settings')">
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <circle cx="12" cy="12" r="3.2" stroke="currentColor" stroke-width="1.8" />
        <path
          d="M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.87-.34 1.7 1.7 0 0 0-1 1.55V21a2 2 0 1 1-4 0v-.09a1.7 1.7 0 0 0-1-1.55 1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.7 1.7 0 0 0 .34-1.87 1.7 1.7 0 0 0-1.55-1H3a2 2 0 1 1 0-4h.09a1.7 1.7 0 0 0 1.55-1 1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.7 1.7 0 0 0 1.87.34h.08a1.7 1.7 0 0 0 1-1.55V3a2 2 0 1 1 4 0v.09a1.7 1.7 0 0 0 1 1.55 1.7 1.7 0 0 0 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.7 1.7 0 0 0-.34 1.87v.08a1.7 1.7 0 0 0 1.55 1H21a2 2 0 1 1 0 4h-.09a1.7 1.7 0 0 0-1.55 1z"
          stroke="currentColor"
          stroke-width="1.8"
          stroke-linejoin="round"
        />
      </svg>
    </button>
  </header>
</template>

<style scoped>
.topbar {
  position: relative;
  display: flex;
  align-items: center;
  gap: 16px;
  height: 44px;
  padding: 0 16px;
  flex-shrink: 0;
  background: var(--bg-topbar);
  backdrop-filter: blur(20px);
  -webkit-backdrop-filter: blur(20px);
  z-index: 10;
}
.brand {
  font-size: 14px;
  font-weight: 600;
  letter-spacing: 0.3px;
}
/* 操作失败提示浮层（R-30）：fixed 定位悬在照片墙上方，完全不参与布局流。
   早期版本是顶栏下的流内条，出现时会把 .view-host 压矮 30px 左右，
   触发 GridScroller 的 ResizeObserver → 重算行高 → 照片墙轻微跳动。
   层级 50：高于顶栏(10)与资源状态 popover(30)，低于设置中心(105)/引导(110)/认证(120) */
.spacer {
  flex: 1;
}
.stat {
  font-size: 12px;
  color: var(--text-2);
}
.asset-counts {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.asset-counts b {
  color: var(--text-1);
  font-weight: 600;
}
.warn {
  color: var(--warn);
}
.resource-status {
  position: relative;
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}
.status-trigger {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  max-width: min(420px, 40vw);
  padding: 5px 7px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--text-2);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
  transition:
    background 0.15s,
    color 0.15s;
}
.status-trigger:hover,
.status-trigger[aria-expanded='true'] {
  background: var(--accent-soft);
  color: var(--accent-strong);
}
.status-trigger.tone-done {
  color: var(--text-1);
}
.status-trigger.tone-warning {
  color: var(--warn);
}
.status-trigger.tone-error {
  color: var(--danger);
}
.status-trigger.tone-error:hover,
.status-trigger.tone-error[aria-expanded='true'] {
  background: color-mix(in srgb, var(--danger) 8%, transparent);
  color: var(--danger);
}
.status-summary {
  overflow: hidden;
  font-weight: 500;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.status-chevron {
  width: 12px;
  height: 12px;
  flex: 0 0 auto;
  fill: none;
  stroke: var(--text-3);
  stroke-width: 1.4;
  stroke-linecap: round;
  stroke-linejoin: round;
  transition: transform 0.18s ease;
}
.status-chevron.expanded {
  transform: rotate(180deg);
}
.status-divider {
  width: 1px;
  height: 18px;
  flex: 0 0 1px;
  background: var(--border);
}
/* 待办提示（疑似重复）：橙色系而不是红色 —— 它不是错误，是一件还没做的小事。
   颜色走 --warn* 令牌（写死 var(--warn) 在其它底色上会糊） */
.dup-hint {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 0 3px 0 9px;
  border-radius: 999px;
  background: var(--warn-bg);
  box-shadow: inset 0 0 0 0.5px var(--warn-border);
  flex: 0 0 auto;
}
.dup-hint-main {
  padding: 3px 0;
  border: 0;
  background: none;
  color: var(--warn);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
  white-space: nowrap;
}
.dup-hint-main b {
  font-weight: 600;
}
.dup-hint-main:hover {
  text-decoration: underline;
}
.dup-hint-x {
  padding: 2px 5px;
  border: 0;
  background: none;
  color: var(--warn);
  font-size: 13px;
  line-height: 1;
  opacity: 0.7;
  cursor: pointer;
}
.dup-hint-x:hover {
  opacity: 1;
}
.dup-hint-x:focus-visible,
.dup-hint-main:focus-visible {
  outline: 2px solid var(--accent-strong);
  outline-offset: 1px;
  border-radius: 6px;
}
.status-trigger:focus-visible,
.user-trigger:focus-visible,
.lib-trigger:focus-visible,
.icon-btn:focus-visible {
  outline: 2px solid var(--accent-strong);
  outline-offset: 2px;
}
.row-action:focus-visible,
.failure-link:focus-visible,
.relink-btn:focus-visible,
.user-menu-item:focus-visible,
.lib-item:focus-visible {
  outline: 2px solid var(--accent-strong);
  outline-offset: 1px;
}
.status-icon,
.popover-icon,
.row-icon {
  display: inline-grid;
  flex: 0 0 auto;
  place-items: center;
}
.status-icon {
  width: 16px;
  height: 16px;
}
.status-icon svg,
.popover-icon svg,
.row-icon svg {
  width: 15px;
  height: 15px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.8;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.tone-active {
  color: var(--accent-strong);
}
.tone-idle {
  color: var(--text-3);
}
.tone-done {
  color: var(--ok);
}
.tone-warning {
  color: var(--warn);
}
.tone-error {
  color: var(--danger);
}
.tone-neutral {
  color: var(--text-3);
}
.status-icon.tone-error svg path:first-child,
.popover-icon.tone-error svg path:first-child,
.row-icon.tone-error svg path:first-child {
  fill: currentColor;
  stroke: currentColor;
}
.icon-cutout {
  stroke: var(--bg-panel);
}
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
.status-popover {
  position: absolute;
  z-index: 30;
  top: calc(100% + 9px);
  left: 0;
  width: min(410px, calc(100vw - 24px));
  padding: 15px 16px 13px;
  border: 1px solid var(--border-card);
  border-radius: 12px;
  background: var(--bg-panel);
  color: var(--text-1);
  box-shadow: var(--shadow);
}
.popover-heading {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding-bottom: 12px;
  border-bottom: 1px solid var(--border);
}
.popover-icon {
  width: 18px;
  height: 18px;
  margin-top: 1px;
}
.heading-copy {
  display: grid;
  min-width: 0;
  flex: 1;
  gap: 4px;
}
.heading-copy strong {
  font-size: 13px;
  font-weight: 650;
}
.heading-copy > span {
  color: var(--text-2);
  font-size: 11px;
  line-height: 1.5;
}
.heading-copy .error-message {
  color: var(--danger);
  overflow-wrap: anywhere;
}
.popover-counts {
  color: var(--text-2);
  font-size: 10px;
  line-height: 1.65;
  text-align: right;
  white-space: nowrap;
}
.popover-counts b {
  color: var(--text-1);
  font-size: 11px;
}
.popover-count-area {
  position: relative;
  display: flex;
  align-items: flex-start;
  gap: 7px;
  flex: 0 0 auto;
}
.count-info {
  display: inline-grid;
  width: 14px;
  height: 14px;
  place-items: center;
  margin-top: 1px;
  padding: 0;
  border: 1px solid var(--text-3);
  border-radius: 50%;
  background: transparent;
  color: var(--text-2);
  font: inherit;
  font-size: 9px;
  font-weight: 650;
  line-height: 1;
  cursor: help;
}
.count-info::after {
  position: absolute;
  z-index: 5;
  top: calc(100% + 8px);
  right: 0;
  width: max-content;
  max-width: min(270px, calc(100vw - 64px));
  padding: 8px 10px;
  border: 1px solid var(--border-card);
  border-radius: 8px;
  background: var(--bg-panel);
  box-shadow: var(--shadow);
  color: var(--text-1);
  content: attr(data-tooltip);
  font-size: 11px;
  font-weight: 400;
  line-height: 1.5;
  text-align: left;
  white-space: normal;
  opacity: 0;
  pointer-events: none;
  transform: translateY(-3px);
  transition:
    opacity 0.14s ease,
    transform 0.14s ease;
}
.count-info:hover::after,
.count-info:focus-visible::after {
  opacity: 1;
  transform: translateY(0);
}
.count-info:focus-visible {
  outline: 2px solid var(--accent-strong);
  outline-offset: 2px;
}
.status-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding-top: 13px;
}
.row-icon {
  width: 27px;
  height: 27px;
  border-radius: 8px;
  background: var(--bg-field);
}
.row-icon.tone-active {
  background: color-mix(in srgb, var(--accent-strong) 12%, transparent);
}
.row-icon.tone-done {
  background: color-mix(in srgb, var(--ok) 12%, transparent);
}
.row-icon.tone-warning {
  background: color-mix(in srgb, var(--warn) 12%, transparent);
}
.row-icon.tone-error {
  background: color-mix(in srgb, var(--danger) 12%, transparent);
}
.row-copy {
  display: grid;
  min-width: 0;
  flex: 1;
  gap: 3px;
}
.row-copy strong {
  font-size: 11px;
  font-weight: 650;
}
.row-copy small {
  color: var(--text-2);
  font-size: 10px;
  line-height: 1.45;
}
.row-value {
  display: inline-flex;
  align-items: center;
  justify-content: flex-end;
  gap: 5px;
  flex: 0 0 auto;
  color: var(--text-2);
  font-size: 10px;
  text-align: right;
}
.row-value .spinner {
  width: 11px;
  height: 11px;
}
.row-check {
  width: 13px;
  height: 13px;
  fill: none;
  stroke: var(--ok);
  stroke-width: 1.8;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.row-warning-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--warn);
}
/* 导入行的两个出口（查看详情 / 取消）。与进度条同样左缩进 37px，对齐行图标右侧文字 */
.import-row-actions {
  display: flex;
  gap: 12px;
  margin: 8px 0 0 37px;
  font-size: 10px;
}
.row-action {
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--accent-strong);
  font: inherit;
  font-size: 10px;
  cursor: pointer;
}
.row-action:hover {
  text-decoration: underline;
}
.row-action.danger {
  color: var(--danger);
}
.row-action.muted {
  color: var(--text-3);
  cursor: default;
}
.row-action.muted:hover {
  text-decoration: none;
}
/* 一键叫停：贴在浮层最底部，用虚线分隔——它不属于上面任何一行任务，
   管的是「所有行」。说明文字在前、按钮在后，视线读完说明正好落在按钮上 */
.stop-all-row {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-top: 11px;
  padding-top: 10px;
  border-top: 1px dashed var(--border);
}
.stop-all-hint {
  flex: 1;
  color: var(--text-3);
  font-size: 10px;
  line-height: 1.5;
}
.stop-all-row .row-action {
  flex: 0 0 auto;
  font-size: 10.5px;
  font-weight: 600;
}
.stop-all-row .row-action:disabled {
  color: var(--text-3);
  cursor: default;
  text-decoration: none;
}
.progress-track {
  height: 5px;
  margin: 11px 0 8px 37px;
  overflow: hidden;
  border-radius: 6px;
  background: var(--bg-field);
}
.progress-track > span {
  display: block;
  height: 100%;
  border-radius: inherit;
  background: var(--accent-strong);
  transition: width 0.35s ease;
}
.thumbnail-stats {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 5px 10px;
  margin-left: 37px;
  color: var(--text-2);
  font-size: 10px;
}
.thumbnail-stats b {
  color: var(--text-1);
  font-weight: 600;
}
.thumbnail-stats .error-message,
.thumbnail-stats .error-message b {
  color: var(--danger);
}
/* F-02 队列指标行：与缩略图统计对齐（margin-left 37px），上边框虚线区分 */
.queue-metrics {
  position: relative;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 5px 10px;
  margin: 10px 0 0 37px;
  padding-top: 9px;
  border-top: 1px dashed var(--border);
  color: var(--text-2);
  font-size: 10px;
}
.queue-metrics b {
  color: var(--text-1);
  font-weight: 600;
}
.failure-link {
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--danger);
  font: inherit;
  cursor: pointer;
}
.failure-link b {
  font: inherit;
  font-weight: 650;
}
.failure-link:hover {
  text-decoration: underline;
}

/* ===== P0 同步按钮：按钮本体样式已移入共享组件 SyncButton.vue；此处仅保留状态提示行 ===== */
/* 状态/提示行：按钮下方独立一行，不再跟按钮横向挤 */
.sync-meta {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-top: 6px;
  min-height: 15px;
}
.sync-note {
  min-width: 0;
  max-width: 260px;
  overflow: hidden;
  color: var(--text-2);
  font-size: 11px;
  line-height: 1.4;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sync-meta:empty {
  display: none;
}
/* 状态行：文字中性灰，颜色信号走前置小圆点 */
.sync-note.info {
  color: var(--text-2);
}
.sync-note.warn {
  color: var(--text-2);
}
.sync-note.ok {
  color: var(--text-2);
}
.sync-note.err {
  color: var(--text-2);
  /* 中断提示包含已下载数量和「继续拉取」引导，不再单行省略截断 */
  max-width: 300px;
  overflow: visible;
  white-space: normal;
  text-overflow: clip;
  line-height: 1.45;
}
.sync-note.muted {
  color: var(--text-3);
}
.sync-dot {
  display: inline-block;
  width: 6px;
  height: 6px;
  margin-right: 6px;
  border-radius: 50%;
  background: var(--text-3);
  vertical-align: 1px;
}
.sync-note.info .sync-dot {
  background: var(--accent-strong);
}
.sync-note.warn .sync-dot {
  background: var(--warn);
}
.sync-note.ok .sync-dot {
  background: var(--ok);
}
.sync-note.err .sync-dot {
  background: var(--danger);
}
/* 进行中/等待时圆点 pulse 动画 */
.sync-note.info .sync-dot,
.sync-note.warn .sync-dot {
  animation: sync-dot-pulse 1.6s ease-in-out infinite;
}
@keyframes sync-dot-pulse {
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

/* ===== P0 认证过期入口（同步按钮旁，仅 expired 显示） ===== */
.relink-btn {
  padding: 3px 8px;
  border: 1px solid var(--warn-border);
  border-radius: 6px;
  background: var(--warn-bg);
  color: var(--warn);
  font: inherit;
  font-size: 10px;
  white-space: nowrap;
  cursor: pointer;
}
.relink-btn:hover {
  background: color-mix(in srgb, var(--warn) 16%, transparent);
}

/* ===== P0 右上角库切换下拉 ===== */
.lib-menu-wrap {
  position: relative;
}

/* ---------------- 用户菜单 ---------------- */

.user-menu-wrap {
  position: relative;
}
.user-trigger {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  padding: 0;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--text-1);
  font: inherit;
  cursor: pointer;
  transition:
    background 0.15s,
    color 0.15s;
}
.user-trigger:hover,
.user-trigger[aria-expanded='true'] {
  background: var(--accent-soft);
  color: var(--accent-strong);
}
.user-menu {
  position: absolute;
  top: 36px;
  right: 0;
  z-index: 40;
  width: 200px;
  padding: 6px;
  border: 1px solid var(--border-card);
  border-radius: 11px;
  background: var(--bg-panel);
  box-shadow: var(--shadow);
}
.user-menu-head {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 8px 10px 7px;
}
.user-menu-name {
  overflow: hidden;
  color: var(--text-1);
  font-size: 13px;
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.user-menu-account {
  overflow: hidden;
  color: var(--text-3);
  font-size: 11px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.user-menu-sep {
  height: 1px;
  margin: 4px 6px;
  background: var(--border);
}
.user-menu-item {
  display: block;
  width: 100%;
  padding: 7px 10px;
  border: none;
  border-radius: 7px;
  background: transparent;
  color: var(--text-1);
  font: inherit;
  font-size: 12px;
  text-align: left;
  cursor: pointer;
}
.user-menu-item:hover {
  background: var(--bg-active);
}
.user-menu-item.danger {
  color: var(--danger);
}
.user-menu-item.danger:hover {
  background: color-mix(in srgb, var(--danger) 10%, transparent);
}
.lib-trigger {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  max-width: 180px;
  height: 30px;
  padding: 0 9px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: transparent;
  color: var(--text-1);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
  transition:
    background 0.15s,
    color 0.15s,
    border-color 0.15s;
}
.lib-trigger:hover,
.lib-trigger[aria-expanded='true'] {
  background: var(--accent-soft);
  border-color: var(--accent-strong);
  color: var(--accent-strong);
}
.lib-trigger:disabled {
  opacity: 0.75;
  cursor: default;
}
.lib-trigger:disabled:hover {
  background: transparent;
  border-color: var(--border);
  color: var(--text-1);
}
.lib-trigger-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.lib-trigger .chev {
  width: 11px;
  height: 11px;
  flex: 0 0 auto;
  fill: none;
  stroke: var(--text-2);
  stroke-width: 2;
  stroke-linecap: round;
  stroke-linejoin: round;
  transition: transform 0.15s;
}
.lib-trigger .chev.open {
  transform: rotate(180deg);
}
.lib-menu {
  position: absolute;
  top: 36px;
  right: 0;
  z-index: 40;
  width: 210px;
  padding: 8px;
  border: 1px solid var(--border-card);
  border-radius: 11px;
  background: var(--bg-panel);
  box-shadow: var(--shadow);
}
.lib-menu-label {
  padding: 4px 8px;
  color: var(--text-3);
  font-size: 11px;
  font-weight: 700;
}
.lib-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 8px 9px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--text-1);
  font: inherit;
  font-size: 13px;
  text-align: left;
  cursor: pointer;
  transition:
    background 0.15s,
    color 0.15s;
}
.lib-item:hover {
  color: var(--accent-strong);
}
.lib-item:disabled {
  opacity: 0.7;
  cursor: default;
}
.lib-item:disabled:hover {
  color: var(--text-1);
}
.lib-item.switching {
  color: var(--accent-strong);
}
/* 当前库：蓝色浅底 + 蓝色 ✓（唯一带底色的项，避免双底色） */
.lib-item.current {
  background: var(--accent-soft);
}
.lib-check {
  color: var(--accent-strong);
  font-weight: 700;
  width: 14px;
  flex: 0 0 auto;
}
.lib-item-name {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.lib-item.new {
  color: var(--accent-strong);
}
.lib-item.new:hover {
  color: var(--accent-ink);
}
.lib-plus {
  font-weight: 700;
  width: 14px;
  flex: 0 0 auto;
}
.lib-menu-sep {
  height: 1px;
  margin: 6px 0;
  background: var(--border);
}

/* 顶栏图标按钮（设置齿轮） */
.icon-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--text-1);
  cursor: pointer;
  transition:
    background 0.15s,
    color 0.15s,
    transform 0.15s;
}
.icon-btn:hover {
  background: var(--accent-soft);
  color: var(--accent-strong);
  transform: scale(1.05);
}

/* 窄屏：顶栏保持一行，把「张照片 · 个视频」让位给状态摘要 */
@media (max-width: 760px) {
  .topbar {
    gap: 8px;
    padding: 0 10px;
  }
  .resource-status {
    gap: 5px;
  }
  .status-trigger {
    max-width: min(45vw, 300px);
    padding: 5px;
    font-size: 11px;
  }
  .status-divider {
    display: none;
  }
  .asset-counts {
    display: none;
  }
  .status-popover {
    left: auto;
    right: -38px;
  }
}
@media (prefers-reduced-motion: reduce) {
  .spinner,
  .sync-note.info .sync-dot,
  .sync-note.warn .sync-dot {
    animation: none;
  }
  .status-chevron,
  .lib-trigger .chev,
  .progress-track > span,
  .icon-btn {
    transition: none;
  }
  .icon-btn:hover {
    transform: none;
  }
}
</style>
