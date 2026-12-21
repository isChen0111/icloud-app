<script setup lang="ts">
/**
 * 设置中心外壳（设计稿 ④）
 *
 * 左侧五个导航页，右侧内容面板：
 * - 照片库管理 → `settings/LibsTab.vue`
 * - 云端对齐检查 → `settings/CloudDiffTab.vue`
 * - 云端空间释放 → `StorageView.vue`（独立组件，早在阶段 4 之前就拆出去了）
 * - 用户与照片库 → `settings/UsersTab.vue`（仅超管可见；S4 由 views/AdminView.vue 迁入）
 * - 详情大图缓存 → `settings/DetailCacheTab.vue`（2026-12-18 从库卡片折叠面板迁出）
 * - 关于 → `settings/AboutTab.vue`
 *
 * 外壳只做四件事：
 * 1. 窗口骨架与导航（ModalShell + 面板滚动容器）；
 * 2. 持有库列表 —— 对齐检查页的「当前库」标题与空间释放页的库名都要它，
 *    所以这份数据必须在外壳级，子页间不互相持有（否则会出现两份不一致的列表）；
 * 3. 决定「列表该不该重拉」（任务签名 / 认证纪元，见下面两处 watch 的注释）；
 * 4. 把子页事件转成对外事件 —— 真正动手（切库、删库、重建照片墙）的责任在 App。
 *
 * 2026-12 拆分前这里是 2558 行单文件（模板 703 + 脚本 818 + 样式 1032）。
 * 拆的理由不是行数本身，而是四个导航页之间**几乎没有共享状态**却被关在同一个 setup 里：
 * 改对齐检查的轮询要读半天库卡片的草稿状态，改库卡片又得绕开 diff 的定时器。
 *
 * 多库约束（与子页共享的口径）：icloudpd 同步全局单任务——某库执行时其他库点「执行」
 * → 后端 409 → 提示等待已有任务完成（不排队），全局任务释放后自动恢复。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { fetchLibraries } from '../api/client'
import { useTaskStore } from '../stores/tasks'
import { selectedLibraryId } from '../stores/librarySelection'
import type { LibraryInfo, SessionUser } from '../types'
import StorageView from './StorageView.vue'
import ModalShell from './base/ModalShell.vue'
import LibsTab from './settings/LibsTab.vue'
import CloudDiffTab from './settings/CloudDiffTab.vue'
import UsersTab from './settings/UsersTab.vue'
import DetailCacheTab from './settings/DetailCacheTab.vue'
import PerformanceTab from './settings/PerformanceTab.vue'
import AboutTab from './settings/AboutTab.vue'
import { Z } from '../utils/layers'

/**
 * 任务状态（同步进度、全局是否忙碌）统一从 tasks store 读 ——
 * 以前靠 App 用 props 传 stats 下来，不仅多一条数据通道，
 * 同步状态还只有 5 秒轮询粒度；现在订阅 store 即可拿到 1.5 秒的活跃频率。
 */
const tasks = useTaskStore()
const stats = computed(() => tasks.stats)
/** 侧栏任务图标：当前激活库正在跑的长任务种类（null = 空闲） */
const busyTaskKind = computed(() => stats.value?.task?.kind ?? null)
const cloudDiffBusy = computed(() => busyTaskKind.value === 'clouddiff')
const migrateBusy = computed(() => busyTaskKind.value === 'migrate')
/** 侧栏「性能与资源」的小标签：跟随 /api/stats 里的当前预设（默认自动） */
const presetNavLabel = computed(() => {
  const p = stats.value?.resources?.preset
  return p === 'conservative' ? '保守' : p === 'performance' ? '性能' : '自动'
})

const props = withDefaults(
  defineProps<{
    /**
     * 当前登录账号。**只用于两件事**：决定侧栏「用户与照片库」那一项显不显示，
     * 以及「是不是超管」的入口判断。
     *
     * 权限判断本身全在后端：非超管手敲调 `/api/users` 一律 403，
     * `UsersTab` 会就地显示「只有超级管理员可以管理账号」。
     */
    currentUser?: SessionUser | null
    /**
     * 认证纪元：App 在「认证成功 / 认证面板关闭」时 +1。
     *
     * 为什么需要它：本页的库列表刷新依赖 taskSignature，而 stats.library 只返回
     * **当前激活库**。在非激活库上完成认证时，后端已经把 auth_status 改成 authed，
     * 但签名不变 → 列表不重拉 → 卡片继续显示「未链接」，要切库才恢复
     * （2026-11-03 修复的「认证成功仍显示未链接」就是这条）。
     */
    authEpoch?: number
    /**
     * 视图重建纪元（切库 +1）。
     *
     * 「云端对齐检查」「云端空间释放」两页都只对当前库有意义，切库时必须整页重来：
     * 否则会出现「页面显示 A 库的候选、点下去写进 B 库」——迁移要删云端，这类错位代价最高。
     */
    libraryEpoch?: number
    /**
     * App 发来的「打开该库的导入弹窗」请求（顶栏/浮层点「查看导入详情」）。
     *
     * 为什么用对象而不是 libId：同一个库连点两次时 id 不变，watch 不会触发；
     * 每次都是新对象（带自增 seq）则天然可靠。App 关闭设置页时会把请求清空，
     * 否则下次手动打开设置页（组件重新挂载 + watch immediate）会莫名其妙弹出导入窗。
     */
    importRequest?: { libId: number; seq: number } | null
  }>(),
  {
    currentUser: null,
    authEpoch: 0,
    importRequest: null,
  },
)

const emit = defineEmits<{
  close: []
  'open-auth': [lib: { id: number; name: string; account: string | null }]
  'new-library': []
  'library-deleted': [payload: { id: number; wasSelected: boolean }]
  /**
   * 已切到另一个库：由 App 完成视图重建（photos 墙/搜索/选中/任务快照），本页不自己刷新。
   * 设置页只是「发起点」，重建责任必须留在 App——设置页卸载/重挂时不该影响照片墙。
   */
  'library-switched': [payload: { id: number; name: string }]
}>()

type Tab = 'libs' | 'clouddiff' | 'storage' | 'users' | 'performance' | 'thumbcache' | 'about'
const tab = ref<Tab>('libs')
/** 子页读写的同一份库列表（LibsTab 用 v-model 直接改，避免第二条数据通道） */
const libraries = ref<LibraryInfo[]>([])
const loading = ref(false)

/** 设置面板的滚动容器：切库后卡片被重排到顶部，必须把它带回视野，否则动画发生在视口外 */
const panelEl = ref<HTMLElement | null>(null)

/** 当前选中库（本浏览器视图状态；「当前库」chip 与对齐检查入口都用它） */
const activeLib = computed(() => libraries.value.find((l) => l.id === selectedLibraryId.value) ?? null)
const activeLibName = computed(() => activeLib.value?.name ?? '当前库')

/**
 * 左侧导航点击。
 *
 * 「云端对齐检查」不再点了就弹窗：导航项的作用是切页面，点到一半突然盖上来一个窗口，
 * 和其他两页（切过去、停在那儿）的行为不一致，也让人以为「这功能就是个弹窗」。
 * 现在统一停在入口页，页里有「打开检查窗口」按钮，想开再开。
 */
function selectTab(next: Tab): void {
  tab.value = next
}

async function loadLibraries(): Promise<void> {
  loading.value = true
  try {
    libraries.value = (await fetchLibraries()).libraries
  } catch {
    // 后端未就绪，保持旧列表
  } finally {
    loading.value = false
  }
}

/**
 * 库列表的刷新时机：不再 5 秒死循环拉一次。
 *
 * 旧实现每 5 秒调一次 /api/libraries，而后端要为**每个库**开一次只读 SQLite 连接
 * 跑 COUNT（含非激活库），纯粹是为了「解除启动中占位 + 跟上同步状态」。
 * 现在同步状态直接来自 tasks store，库列表只在「可能真的变了」时重拉：
 * 资产数据版本、同步状态与归属、导入状态、激活库变化。
 * 300ms 防抖是为了合并「导入结束 → 立刻触发全库扫描」这种连续跳变。
 */
const taskSignature = computed(() => {
  const s = stats.value
  if (!s) return ''
  return [
    s.library?.id ?? 0,
    s.library?.authStatus ?? '',
    s.dataVersion,
    s.sync.status,
    s.sync.libraryId,
    s.import.status,
  ].join('|')
})

let reloadTimer: number | undefined
watch(taskSignature, (next, prev) => {
  // 首次快照不算「变化」：onMounted 已经主动拉过一次，避免打开设置页就请求两遍
  if (!next || !prev || next === prev) return
  window.clearTimeout(reloadTimer)
  reloadTimer = window.setTimeout(() => void loadLibraries(), 300)
})

/**
 * 认证纪元变化 → 直接重拉库列表（不防抖）。
 * 认证成功/关闭面板是低频且明确的「列表一定变了」事件，等下一次 stats 签名变化
 * 在非激活库场景下根本等不到（见 props.authEpoch 注释）。
 */
watch(
  () => props.authEpoch,
  () => void loadLibraries(),
)

/**
 * 子页里的处置动作改动了库内容（对齐检查清理了本地副本 / 空间释放迁移了云端视频）。
 *
 * 外壳能做的只有「重拉一次库列表 + 刷一下顶栏统计快照」；照片墙的滚动位置与选中态不动——
 * 用户此刻多半还在设置页，回墙时会自己按需加载。子页自己那份摘要各自刷新。
 */
function onDataChanged(): void {
  void loadLibraries()
  void tasks.refresh({ force: true })
}

/** 关闭时释放订阅（任务在跑则仍按活跃频率轮询，不受影响） */
let releaseTasks: (() => void) | null = null

onMounted(() => {
  // 设置中心打开期间把轮询提到活跃档（1.5s），关闭后自然回落
  releaseTasks = tasks.subscribe()
  void loadLibraries()
})
onBeforeUnmount(() => {
  releaseTasks?.()
  window.clearTimeout(reloadTimer)
})
</script>

<template>
  <ModalShell :z="Z.panel" name="settings" @close="emit('close')">
    <section class="settings-window" role="dialog" aria-modal="true" aria-labelledby="settings-title">
      <header class="settings-header">
        <strong id="settings-title">设置</strong>
        <button class="settings-close" type="button" aria-label="关闭" @click="emit('close')">×</button>
      </header>

      <div class="settings-body">
        <!-- 左侧导航 -->
        <nav class="settings-nav">
          <div class="settings-nav-label">
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <rect x="2.2" y="3" width="11.6" height="10" rx="1.8" />
              <circle cx="6" cy="6.4" r="1" />
              <path d="m3.4 11.4 3.1-3 2.2 2.1 1.6-1.5 2.4 2.4" />
            </svg>
            <span>照片库</span>
          </div>
          <button
            class="settings-nav-item"
            :class="{ selected: tab === 'libs' }"
            type="button"
            @click="selectTab('libs')"
          >
            照片库管理
          </button>
          <button
            class="settings-nav-item"
            :class="{ selected: tab === 'clouddiff', busy: cloudDiffBusy }"
            type="button"
            :aria-busy="cloudDiffBusy"
            :title="cloudDiffBusy ? '云端对齐检查正在执行' : undefined"
            @click="selectTab('clouddiff')"
          >
            <span>云端对齐检查</span>
            <span v-if="cloudDiffBusy" class="settings-nav-busy" aria-hidden="true"></span>
          </button>
          <button
            class="settings-nav-item"
            :class="{ selected: tab === 'storage', busy: migrateBusy }"
            type="button"
            :aria-busy="migrateBusy"
            :title="migrateBusy ? '云端空间释放任务正在执行' : undefined"
            @click="selectTab('storage')"
          >
            <span>云端空间释放</span>
            <span v-if="migrateBusy" class="settings-nav-busy" aria-hidden="true"></span>
          </button>
          <!-- 管理项只在超管这里出现一次。分组标题写「管理员配置」：
               它管的是账号与权限，不是这台电脑的偏好设置。 -->
          <template v-if="currentUser?.isSuper">
            <div class="settings-nav-label gap">
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <path d="M8 2.2 13 4v3.8c0 3-2 5-5 6-3-1-5-3-5-6V4z" />
                <path d="m5.8 8 1.5 1.5 2.9-2.9" />
              </svg>
              <span>管理员配置</span>
            </div>
            <button
              class="settings-nav-item"
              :class="{ selected: tab === 'users' }"
              type="button"
              @click="selectTab('users')"
            >
              用户与照片库
            </button>
          </template>
          <div class="settings-nav-label gap">
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <rect x="2.2" y="2.2" width="4.8" height="4.8" rx="1.2" />
              <rect x="9" y="2.2" width="4.8" height="4.8" rx="1.2" />
              <rect x="2.2" y="9" width="4.8" height="4.8" rx="1.2" />
              <rect x="9" y="9" width="4.8" height="4.8" rx="1.2" />
            </svg>
            <span>应用</span>
          </div>
          <button
            class="settings-nav-item"
            :class="{ selected: tab === 'performance' }"
            type="button"
            @click="selectTab('performance')"
          >
            <span>性能与资源</span>
            <span class="settings-nav-pill">{{ presetNavLabel }}</span>
          </button>
          <button
            class="settings-nav-item"
            :class="{ selected: tab === 'thumbcache' }"
            type="button"
            @click="selectTab('thumbcache')"
          >
            详情大图缓存
          </button>
          <button
            class="settings-nav-item"
            :class="{ selected: tab === 'about' }"
            type="button"
            @click="selectTab('about')"
          >
            关于
          </button>
        </nav>

        <!-- 右内容面板：四个导航页各是一个独立组件，靠 v-if 挂载/卸载
             （各页的轮询与定时器因此天然随切页停掉，不需要外壳再 watch tab） -->
        <div ref="panelEl" class="settings-panel">
          <CloudDiffTab
            v-if="tab === 'clouddiff'"
            :active-lib="activeLib"
            :active-lib-name="activeLibName"
            @changed="onDataChanged"
          />

          <!-- 云端空间释放：按容量把 iCloud 视频迁到导入目录并删除云端原片 -->
          <StorageView
            v-else-if="tab === 'storage'"
            :library-epoch="libraryEpoch ?? 0"
            :library-name="activeLibName"
            :libraries="libraries"
            @changed="onDataChanged"
          />

          <LibsTab
            v-else-if="tab === 'libs'"
            v-model:libraries="libraries"
            :loading="loading"
            :import-request="importRequest"
            :reload="loadLibraries"
            :get-panel-el="() => panelEl"
            @open-auth="(lib) => emit('open-auth', lib)"
            @new-library="emit('new-library')"
            @library-deleted="(payload) => emit('library-deleted', payload)"
            @library-switched="(payload) => emit('library-switched', payload)"
          />

          <!-- 用户与照片库：仅超管可见（入口判断在这里，权限在后端）。
               删账号可能把库转到超管名下，所以 changed 时要重拉库列表——
               否则用户切到「照片库管理」会看不到刚转过来的库。 -->
          <UsersTab v-else-if="tab === 'users'" @libraries-changed="onDataChanged" />

          <!-- 性能与资源：机器级弹性调度可视化 + 自动/保守/性能安全预设。
               所有登录用户可查看，仅超管可切换（后端 requireSuper 兜底）。 -->
          <PerformanceTab v-else-if="tab === 'performance'" :can-edit="currentUser?.isSuper === true" />

          <!-- 详情大图缓存：所有库一行一个，读当前占用 / 改保留期 / 立即清理。
               保留期写在各自库的 detail_cache_days，所以直接复用外壳这份库列表。 -->
          <DetailCacheTab v-else-if="tab === 'thumbcache'" v-model:libraries="libraries" />

          <AboutTab v-else />
        </div>
      </div>
    </section>
  </ModalShell>
</template>

<style scoped>
.settings-window {
  /* 用 calc(100vw - 48px) 而不是 100%：外层 ModalShell 是 grid 居中，隐式列是
     auto 轨 —— 内容（对齐检查的表格）的 min-content 会把轨撑到比视口还宽，
     此时 100% 拿到的是那条被撑宽的轨，而不是可视宽度，窗口右侧就被裁掉了。
     vw 直接对准视口，48 = 遮罩左右各 24px 的内边距，绕开父容器测量。 */
  width: min(880px, calc(100vw - 48px));
  min-width: 0;
  /* 固定高度：各导航页内容长短不一，用 max-height 会让窗口随页面伸缩，
     切换时整块窗口跳一下、周围遮罩也跟着变，观感很碎。固定后内容在面板内滚动。
     小屏（92vh 不够 680）时仍按视口收缩，不会顶出屏幕。 */
  height: min(600px, 90vh);
  display: flex;
  flex-direction: column;
  border: 1px solid var(--border-card);
  border-radius: 14px;
  background: var(--bg-panel);
  color: var(--text-1);
  box-shadow: 0 20px 60px rgb(0 0 0 / 22%);
  overflow: hidden;
}
.settings-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 13px 16px;
  border-bottom: 1px solid var(--border-card);
  flex-shrink: 0;
}
.settings-header strong {
  font-size: 14px;
  font-weight: 700;
}
.settings-close {
  width: 26px;
  height: 26px;
  padding: 0;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--text-2);
  font-size: 17px;
  line-height: 1;
  cursor: pointer;
}
.settings-close:hover {
  background: var(--bg-hover);
  color: var(--text-1);
}
.settings-close:focus-visible {
  outline: 2px solid var(--accent-strong);
  outline-offset: 2px;
}
/* flex:1 必须写：窗口高度固定后，body 不拉伸就只有内容那么高，
   面板的 overflow:auto 永远不生效（内容溢出会顶出窗口而不是内部滚动） */
.settings-body {
  display: flex;
  flex: 1;
  min-height: 0;
}
.settings-hint {
  margin: 12px 0 0;
  font-size: 11px;
  line-height: 1.6;
  color: var(--text-2);
}

.settings-nav {
  width: 170px;
  flex-shrink: 0;
  padding: 16px 12px;
  border-right: 1px solid var(--border-card);
  overflow: auto;
}
/* 分组标签：弱化为纯标题（与菜单项明显区分：小字、无按钮感） */
.settings-nav-label {
  display: flex;
  align-items: center;
  gap: 5px;
  padding: 0 10px;
  margin-bottom: 6px;
  color: var(--text-3);
  font-size: 10.5px;
  font-weight: 700;
  letter-spacing: 0.6px;
}
.settings-nav-label svg {
  width: 12px;
  height: 12px;
  flex-shrink: 0;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.4;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.settings-nav-label.gap {
  margin-top: 20px;
}
.settings-nav-item {
  position: relative;
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  /* 上下留 1px 缝：相邻两项的 hover 底色不会连成一整块 */
  margin-bottom: 1px;
  padding: 7px 10px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--text-2);
  font: inherit;
  font-size: 12.5px;
  text-align: left;
  cursor: pointer;
  transition:
    background 0.15s,
    color 0.15s;
}
.settings-nav-item:focus-visible {
  outline: 2px solid var(--accent-strong);
  outline-offset: -2px;
}
.settings-nav-pill {
  margin-left: auto;
  padding: 1px 5px;
  border-radius: 999px;
  background: var(--bg-field);
  color: var(--text-3);
  font-size: 9.5px;
  font-weight: 600;
  line-height: 1.4;
  white-space: nowrap;
}
.settings-nav-item.selected .settings-nav-pill {
  background: var(--accent-soft);
  color: var(--accent-ink);
}
/* 任务执行中的动态小图标：靠右显示，不改变导航项宽度和点击区域 */
.settings-nav-busy {
  flex-shrink: 0;
  width: 12px;
  height: 12px;
  margin-left: auto;
  box-sizing: border-box;
  border: 2px solid var(--border);
  border-top-color: var(--accent);
  border-radius: 50%;
  animation: settings-nav-spin 0.75s linear infinite;
}
@keyframes settings-nav-spin {
  to {
    transform: rotate(360deg);
  }
}
@media (prefers-reduced-motion: reduce) {
  .settings-nav-busy {
    animation: none;
    border-color: var(--accent);
    opacity: 0.65;
  }
  .settings-nav-item {
    transition: none;
  }
}
/* hover 用中性底、选中用「左侧竖线 + 蓝字」：
   原来两者都是淡蓝色块（8% 与 12%），几乎分不清，两项挨着时还会连成一大块蓝色。 */
.settings-nav-item:hover {
  background: var(--bg-field);
  color: var(--text-1);
}
.settings-nav-item.selected {
  color: var(--accent-ink);
  font-weight: 600;
}
.settings-nav-item.selected::before {
  content: '';
  position: absolute;
  left: 0;
  top: 50%;
  width: 2px;
  height: 13px;
  margin-top: -6.5px;
  border-radius: 1px;
  background: var(--accent);
}
.settings-panel {
  flex: 1;
  padding: 18px 22px 24px;
  overflow: auto;
  min-width: 0;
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
@media (max-width: 700px) {
  .settings-body {
    flex-direction: column;
  }
  .settings-nav {
    display: flex;
    gap: 4px;
    width: 100%;
    padding: 8px 10px;
    border-right: 0;
    border-bottom: 1px solid var(--border-card);
    overflow-x: auto;
  }
  .settings-nav-label {
    display: none;
  }
  .settings-nav-item {
    flex: 0 0 auto;
    width: auto;
    margin-bottom: 0;
    white-space: nowrap;
  }
  .settings-panel {
    padding: 14px;
  }
}
</style>
