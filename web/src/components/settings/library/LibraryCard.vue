<script setup lang="ts">
/**
 * 照片库卡片
 *
 * 从 LibsTab.vue 拆出：一张库卡片的展示与局部动作入口（标题状态、统计、路径、
 * 激活库同步/导入栏、非激活库切换条、同步设置、运行日志）。
 * 列表排序、切库、删除、菜单互斥等跨卡片状态仍由父级 LibsTab 统一管理。
 */
import { computed } from 'vue'
import {
  canSync,
  libAuthAction,
  libAuthHint,
  libAuthLabel,
  libAuthState,
  libAuthTone,
} from '../../../utils/libAuth'
import type { LibraryInfo, LibraryTaskSummary, Stats } from '../../../types'
import SyncButton from '../../SyncButton.vue'
import LibraryConfigPanel from './LibraryConfigPanel.vue'
import LibraryLogPanel from './LibraryLogPanel.vue'

const props = defineProps<{
  lib: LibraryInfo
  selected: boolean
  swapped: boolean
  stats: Stats | null
  libraryTask: LibraryTaskSummary | null
  pick: 'full' | 'inc' | null
  switching: boolean
  switchFailure: string
  syncError: string
  menuOpen: boolean
  configOpen: boolean
  logOpen: boolean
  syncLogLines: string[]
  copiedKey: string
  dupTotal: number
  dupCount: number
  dupHandled: number
}>()

const emit = defineEmits<{
  'toggle-menu': []
  'open-auth': []
  delete: []
  'toggle-config': []
  'toggle-log': []
  'config-saved': [payload: { id: number; untilFound: number; recentLimit: number }]
  error: [message: string]
  copy: [field: 'root' | 'cache' | 'cookie']
  'open-import': []
  'pick-sync': [kind: 'full' | 'inc']
  'run-sync': []
  'cancel-sync': []
  'resume-sync': []
  switch: []
  'open-duplicates': []
}>()

/** 本库的 iCloud 链接状态（四态；判断统一走 utils/libAuth，见那里的注释） */
const auth = computed(() => libAuthState(props.lib))
const authAction = computed(() => libAuthAction(auth.value))
const authLabel = computed(() => libAuthLabel(auth.value))
const authTone = computed(() => libAuthTone(auth.value))
/** 本库能否发起同步：纯本地 / 待完成登录 / 会话过期一律前端锁死（后端也会 409，但没必要让用户白点） */
const authLocked = computed(() => !canSync(auth.value))
const authLockHint = computed(() => libAuthHint(auth.value))

/** 每张卡片的后台任务状态文案（覆盖非当前库；只显示主导任务） */
const TASK_LABELS: Record<LibraryTaskSummary['kind'], string> = {
  sync: '同步中',
  import: '导入中',
  clouddiff: '云端对齐中',
  migrate: '视频迁移中',
  scan: '扫描中',
}
const libraryTaskLabel = computed(() => {
  const task = props.libraryTask
  if (!task) return ''
  return task.status === 'waiting_retry' ? '等待重试' : TASK_LABELS[task.kind]
})

/** 某库自己是否正在执行任务（全局同步忙碌且同步任务归属该库） */
const thisLibBusy = computed(() => {
  const sync = props.stats?.sync
  if (!sync || sync.libraryId !== props.lib.id) return false
  return sync.status === 'running' || sync.status === 'waiting_retry'
})

/** 状态行颜色：蓝=进行中 黄=等待 绿=完成 红=失败 */
function syncStatusClass(status?: string): string {
  if (status === 'running') return 'info'
  if (status === 'waiting_retry') return 'warn'
  if (status === 'done') return 'ok'
  if (status === 'error') return 'err'
  return ''
}

/** 中断后可恢复：错误终态且未被登录态锁死（内部统一全量补漏，界面只叫「继续拉取」） */
const syncResumable = computed(() => {
  return (
    props.stats?.sync.libraryId === props.lib.id && props.stats?.sync.status === 'error' && !authLocked.value
  )
})

/**
 * 「导入照片」按钮的文案：该库正在导入时直接显示进度。
 *
 * 这是关掉导入弹窗后最容易被发现的落点——用户到设置页想再导入一次，看到按钮上写着
 * 「导入中 37%」就知道任务还在跑，点一下即可回到进度视图（弹窗会自己识别进行中）。
 */
const importButtonText = computed(() => {
  const i = props.stats?.import
  if (!i || i.libraryId !== props.lib.id) return '导入照片'
  const busy = i.status === 'running' || (i.status === 'cancelled' && i.finishedAt == null)
  if (!busy) return '导入照片'
  if (i.phase === 'scanning') return '正在对账…'
  if (i.totalFiles > 0) {
    return `导入中 ${Math.min(100, Math.floor((i.processedFiles / i.totalFiles) * 100))}%`
  }
  return '导入中…'
})

/**
 * 千分位格式化：一万多张照片写成 12190 很难一眼读出量级，分隔后是「12,190」。
 * 顶栏统计（App.vue）早就在用同一套格式，设置页跟上，两处数字看起来才是一家人。
 */
const numberFormat = new Intl.NumberFormat('zh-CN')
function fmt(n: number): string {
  return numberFormat.format(n)
}
</script>

<template>
  <article class="lib-card" :class="{ current: selected, swapped }">
    <div class="lib-card-head">
      <div class="lib-card-title-wrap">
        <strong class="lib-card-name">{{ lib.name }}</strong>
        <!-- 两个状态维度并列：是否当前库 / iCloud 是否已链接。
             两边都有底色，多个库之间扫一眼就能比出差异 -->
        <span class="pill" :class="selected ? 'current' : 'idle'">{{ selected ? '当前' : '未选中' }}</span>
        <span class="pill" :class="authTone">{{ authLabel }}</span>
        <!-- 后台任务状态：呼吸圆点 + 深色文字；只看当前库会漏掉切走后仍在跑的任务 -->
        <span
          v-if="libraryTask"
          class="lib-task"
          :class="{ waiting: libraryTask.status === 'waiting_retry' }"
        >
          <i class="lib-task-dot" aria-hidden="true" />
          <span>{{ libraryTaskLabel }}</span>
        </span>
      </div>
      <div class="lib-card-actions">
        <!-- 三种「还不能同步」都有入口，但文案不同：纯本地库是「绑定 iCloud」（可稍后），
             未完登录是「继续登录」，过期是「重新登录」。已链接后的低频重登收进「更多」 -->
        <button
          v-if="authAction"
          class="ui-btn ui-btn-primary"
          type="button"
          :title="authLockHint"
          @click="emit('open-auth')"
        >
          {{ authAction }}
        </button>
        <div class="more-wrap">
          <button
            class="ui-btn ui-btn-ghost more"
            type="button"
            :aria-expanded="menuOpen"
            aria-haspopup="menu"
            title="更多操作"
            @click.stop="emit('toggle-menu')"
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <circle cx="3.4" cy="8" r="1.5" />
              <circle cx="8" cy="8" r="1.5" />
              <circle cx="12.6" cy="8" r="1.5" />
            </svg>
          </button>
          <div v-if="menuOpen" class="more-menu" role="menu">
            <!-- 未链接/过期已经在标题行放了按钮，这里只留「已链接库的重登」入口 -->
            <button v-if="auth === 'authed'" type="button" role="menuitem" @click.stop="emit('open-auth')">
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <path d="M6.2 2.2a5.8 5.8 0 1 0 3.6 10.6" />
                <path d="M9.6 2.4h4.2v4.2" />
                <path d="m13.6 2.6-5 5" />
              </svg>
              重新登录 iCloud
            </button>
            <button class="danger" type="button" role="menuitem" @click.stop="emit('delete')">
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
      <span class="bd-key">云端备份目录</span>
      <span class="bd-count">{{ fmt(lib.icloud.photos + lib.icloud.videos) }} 项</span>
      <span class="bd-rest">{{ fmt(lib.icloud.photos) }} 张照片 · {{ fmt(lib.icloud.videos) }} 个视频</span>
      <span class="bd-key">本地导入目录</span>
      <span class="bd-count">{{ fmt(lib.imported.photos + lib.imported.videos) }} 项</span>
      <span class="bd-rest"
        >{{ fmt(lib.imported.photos) }} 张照片 · {{ fmt(lib.imported.videos) }} 个视频</span
      >
    </div>
    <!-- 补绑 iCloud 之后同一张照片会在 icloud/ 与 import/ 各存一份，照片墙显示两遍。
         只在当前库、且真有候选时出现；处理入口在弹窗里逐项确认 -->
    <div v-if="selected && dupTotal > 0" class="lib-card-dup">
      <span class="dup-key">疑似重复</span>
      <span class="dup-desc">
        <template v-if="dupCount > 0"
          >{{ dupCount }} 项可能是同一张照片（云端备份目录与本地导入目录各一份，文件都还在）</template
        >
        <template v-else>已处理 {{ dupHandled }} 项重复，可随时撤销</template>
      </span>
      <button class="settings-link" type="button" @click="emit('open-duplicates')">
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
              <code>icloud/</code> 是云端备份目录，随着云端保持同步；<code>import/</code>
              是本地导入目录，迁移过来和其他来源的资源都放这里。要加自己的照片请用「导入」，直接复制进去会让日期取错、重复照片认不出来。
            </span>
          </span>
        </span>
        <code>{{ lib.libraryRoot ?? '—' }}</code>
        <button v-if="lib.libraryRoot" class="meta-copy" type="button" @click="emit('copy', 'root')">
          {{ copiedKey === `${lib.id}:root` ? '已复制' : '复制' }}
        </button>
      </div>
      <div class="meta-row">
        <span class="meta-key">缓存</span>
        <code>{{ lib.cacheDir ?? '—' }}</code>
        <button v-if="lib.cacheDir" class="meta-copy" type="button" @click="emit('copy', 'cache')">
          {{ copiedKey === `${lib.id}:cache` ? '已复制' : '复制' }}
        </button>
      </div>
      <div class="meta-row">
        <span class="meta-key">会话</span>
        <code>{{ lib.cookieDir ?? '—' }}</code>
        <button v-if="lib.cookieDir" class="meta-copy" type="button" @click="emit('copy', 'cookie')">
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
    <div v-if="selected" class="lib-sync-row">
      <button
        class="ui-btn import"
        type="button"
        title="导入本地照片目录（本机迁移 / 其他设备上传）"
        @click="emit('open-import')"
      >
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <path d="M8 2.6v7" />
          <path d="m5.2 6.9 2.8 2.8 2.8-2.8" />
          <path d="M3 11.4v1.4a.8.8 0 0 0 .8.8h8.4a.8.8 0 0 0 .8-.8v-1.4" />
        </svg>
        {{ importButtonText }}
      </button>
      <SyncButton
        :busy="thisLibBusy"
        :finalizing="stats?.sync.libraryId === lib.id && stats?.sync.phase === 'finalizing'"
        :picked="pick"
        :disabled="false"
        :locked="authLocked"
        :locked-hint="authLockHint"
        :resume="syncResumable"
        @pick="(k) => emit('pick-sync', k)"
        @run="emit('run-sync')"
        @cancel="emit('cancel-sync')"
        @resume="emit('resume-sync')"
      />
      <!-- 云端对齐检查已移到左侧导航：它和「云端空间释放」都是库级功能，
           挤在卡片按钮行里会跟导入/同步抢位置，且卡片按钮无法表达
           「这是针对当前库的审计」这层语义 -->
      <span v-if="syncError && (pick || thisLibBusy)" class="sync-note err"
        ><i class="sync-dot" aria-hidden="true" />{{ syncError }}</span
      >
      <span v-else-if="thisLibBusy" class="sync-note" :class="syncStatusClass(stats!.sync.status)"
        ><i class="sync-dot" aria-hidden="true" />{{ stats!.sync.message }}</span
      >
      <span v-else-if="stats?.sync.status === 'done' && stats.sync.libraryId === lib.id" class="sync-note ok">
        <i class="sync-dot" aria-hidden="true" />同步完成，本次下载 {{ stats.sync.downloaded }} 项
      </span>
      <!-- 同步中断终态：与顶栏共用后端机器文案（统一叫「继续拉取」），旁边按钮同步变成恢复主按钮 -->
      <span
        v-else-if="stats?.sync.status === 'error' && stats.sync.libraryId === lib.id"
        class="sync-note err"
      >
        <i class="sync-dot" aria-hidden="true" />{{ stats.sync.message }}
      </span>
      <!-- 未链接/过期：按钮已锁死，旁边把「为什么点不动、下一步做什么」写清楚 -->
      <span v-else-if="authLocked" class="sync-note warn">
        <i class="sync-dot" aria-hidden="true" />{{ authLockHint }}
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
          class="ui-btn ui-btn-primary switch"
          type="button"
          :disabled="switching"
          title="切换到这个照片库（纯界面切换，不会启动同步）"
          @click="emit('switch')"
        >
          <span v-if="switching" class="spinner" />
          <svg v-else class="switch-ico" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M2.4 8h7.2" />
            <path d="M7 5 10 8l-3 3" />
            <path d="M13.2 3.4v9.2" />
          </svg>
          {{ switching ? '切换中…' : '切换到此库' }}
        </button>
      </div>
      <!-- 切库失败（如任务在跑 409）就地说清，否则点了没反应 -->
      <p v-if="switchFailure" class="inactive-err" role="alert">{{ switchFailure }}</p>
    </div>
    <!-- iCloud 同步设置：untilFound / recentLimit 可编辑；其他 icloudpd 官方参数按默认值锁死只读。
         叫「照片库配置」会让人以为照片目录/缓存也能在这里改，实际这两项由程序按库名派生。
         折叠状态下也显示当前两个关键参数，顺序为「标题 → 折叠箭头 → 参数摘要」 -->
    <LibraryConfigPanel
      :lib="lib"
      :open="configOpen"
      @toggle="emit('toggle-config')"
      @saved="emit('config-saved', $event)"
      @error="emit('error', $event)"
    />

    <!-- icloudpd 运行日志（该库任务输出，按钮下方独立整行，随任务快照更新） -->
    <LibraryLogPanel
      v-if="stats?.sync.libraryId === lib.id && syncLogLines.length"
      :lines="syncLogLines"
      :open="logOpen"
      @toggle="emit('toggle-log')"
    />
  </article>
</template>

<style scoped>
/* 疑似重复：琥珀色提示条 —— 它不是错误，只是待办 */
.lib-card-dup {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
  margin: 8px 0 2px;
  padding: 7px 10px;
  border: 1px solid var(--warn-line);
  border-radius: 8px;
  background: var(--warn-soft);
  font-size: 11.5px;
}
.dup-key {
  flex: none;
  color: var(--warn);
  font-weight: 600;
}
.dup-desc {
  color: var(--text-2);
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

/* 标准浅卡片：--surface-card + --border-card；当前库用蓝色描边 + 淡蓝内环 + 极浅蓝渐变表达选中 */
.lib-card {
  position: relative;
  margin-bottom: 10px;
  padding: 13px 15px;
  border: 1px solid var(--border-card);
  border-radius: 10px;
  background: var(--surface-card);
  transition:
    border-color 0.18s ease,
    box-shadow 0.18s ease,
    background 0.18s ease;
}
/* 当前库：同心环跟随圆角，四边等宽，不出现错位；底色只留很浅的蓝色引导 */
.lib-card.current {
  border-color: var(--accent-line);
  box-shadow:
    0 0 0 1px color-mix(in srgb, var(--accent-strong) 28%, transparent),
    0 3px 10px color-mix(in srgb, var(--accent-strong) 10%, transparent);
  background:
    linear-gradient(
      90deg,
      color-mix(in srgb, var(--accent-strong) 8%, transparent),
      color-mix(in srgb, var(--accent-strong) 2%, transparent) 52%,
      transparent 82%
    ),
    var(--surface-card-hover);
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
    box-shadow: 0 0 0 0 color-mix(in srgb, var(--accent-strong) 45%, transparent);
  }
  100% {
    opacity: 0;
    box-shadow: 0 0 0 12px color-mix(in srgb, var(--accent-strong) 0%, transparent);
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
  height: 20px;
  padding: 0 8px;
  border-radius: 999px;
  font-size: 10.5px;
  font-weight: 600;
  line-height: 1;
}
/* 当前：淡蓝底 + 深蓝字，与全局强调胶囊口径一致 */
.pill.current {
  background: var(--accent-soft);
  color: var(--accent-ink);
}
.pill.ok {
  background: var(--ok-soft);
  color: var(--ok);
}
.pill.warn {
  background: var(--warn-soft);
  color: var(--warn);
}
/* 未激活：中性灰。与蓝色「当前」成对，但比琥珀色「未链接」安静——
   未激活只是「当前没在用」，不是需要处理的异常 */
.pill.idle {
  background: var(--bg-field);
  color: var(--text-2);
}
/* 后台任务状态：呼吸小圆点 + 深色文字。
 * 点色走 --task-active（紫色），避免和「当前」蓝色、「已链接」绿色撞色；
 * 文字保持深色不抢标题。等待重试统一切到 --warn。 */
.lib-task {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 20px;
  color: var(--text-1);
  font-size: 11px;
  font-weight: 600;
  line-height: 1;
  white-space: nowrap;
}
.lib-task-dot {
  position: relative;
  flex-shrink: 0;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--task-active);
}
.lib-task-dot::after {
  content: '';
  position: absolute;
  inset: 0;
  border-radius: 50%;
  background: var(--task-active);
  opacity: 0.3;
  animation: lib-task-breathe 2s ease-out infinite;
}
.lib-task.waiting {
  color: var(--warn);
}
.lib-task.waiting .lib-task-dot,
.lib-task.waiting .lib-task-dot::after {
  background: var(--warn);
}
@keyframes lib-task-breathe {
  0% {
    transform: scale(1);
    opacity: 0.3;
  }
  100% {
    transform: scale(2.7);
    opacity: 0;
  }
}
@media (prefers-reduced-motion: reduce) {
  .lib-task-dot::after {
    animation: none;
    opacity: 0;
  }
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
.more {
  width: 26px;
  padding: 0;
}
.more svg {
  width: 14px;
  height: 14px;
  fill: currentColor;
  stroke: none;
}
.more-menu {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  z-index: 40;
  min-width: 158px;
  padding: 4px;
  border: 1px solid var(--border-card);
  border-radius: 9px;
  background: var(--bg-panel);
  box-shadow: var(--shadow);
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
.more-menu button:focus-visible {
  outline: 2px solid var(--accent-strong);
  outline-offset: -2px;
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
  background: var(--accent-soft);
  color: var(--accent-ink);
}
.more-menu button:hover svg {
  stroke: var(--accent-ink);
}
.more-menu button.danger {
  color: var(--danger);
}
.more-menu button.danger svg {
  stroke: var(--danger);
}
.more-menu button.danger:hover {
  background: color-mix(in srgb, var(--danger) 8%, transparent);
  color: var(--danger);
}
.more-menu button.danger:hover svg {
  stroke: var(--danger);
}
.switch-ico {
  flex-shrink: 0;
}
/* 信息列表：label 固定宽灰色，value 主色，扫读对齐 */
.lib-card-meta {
  margin-top: 9px;
  padding-top: 9px;
  border-top: 1px solid var(--border-soft);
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
  height: 22px;
  padding: 0 7px;
  border: 1px solid var(--border-card);
  border-radius: 6px;
  background: transparent;
  color: var(--text-3);
  font: inherit;
  font-size: 10.5px;
  cursor: pointer;
}
.meta-copy:hover {
  border-color: var(--accent-strong);
  color: var(--accent-ink);
}
.meta-copy:focus-visible {
  outline: 2px solid var(--accent-strong);
  outline-offset: 2px;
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
  stroke: var(--accent-strong);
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
  border: 1px solid var(--border-card);
  border-radius: 8px;
  background: var(--bg-panel);
  box-shadow: var(--shadow);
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
 * 层级按 DESIGN.md：字号/字重 > 颜色深浅。总量和每个来源的「N 项」用 --text-1 + 600，
 * 照片/视频细分压到 --text-3，标签用 --text-2；数字统一 tabular-nums，避免宽度跳动。 */
.lib-card-count {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 4px 8px;
  margin-top: 6px;
}
.count-total {
  color: var(--text-1);
  font-size: 12px;
  font-weight: 650;
  font-variant-numeric: tabular-nums;
}
.count-rest {
  color: var(--text-3);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}
/* 来源明细：一道 1px 竖线 + 9px 缩进，明确「这两行是上面那个数的拆解」。
 * 三列分别放目录名 / 该来源总项数 / 照片与视频细分，列宽随最长内容对齐。 */
.lib-card-breakdown {
  display: grid;
  grid-template-columns: auto auto minmax(0, 1fr);
  align-items: baseline;
  gap: 3px 10px;
  margin: 5px 0 0 1px;
  padding-left: 9px;
  border-left: 1px solid var(--border-card);
  font-size: 11px;
}
.bd-key {
  color: var(--text-2);
}
.bd-count {
  color: var(--text-1);
  font-size: 11.5px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.bd-rest {
  color: var(--text-3);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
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
  border-top: 1px solid var(--border-soft);
}
.lib-sync-row > .ui-btn {
  flex-shrink: 0;
}
/* 非激活库：一条说明 + 一个出口。原先这里是「锁定同步按钮 + 一句说明 + 锁定导入按钮」，
   三个东西都在说同一件事（先切换），现在合并成一条 */
.lib-inactive-bar {
  display: grid;
  gap: 6px;
  margin-top: 10px;
  padding: 9px 11px;
  border: 1px dashed var(--border-card);
  border-radius: 9px;
  background: var(--surface-soft);
}
.inactive-line {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.inactive-err {
  margin: 0;
  color: var(--danger);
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
.inactive-line .ui-btn.switch {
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

/* 同步按钮本体样式统一在共享组件 SyncButton.vue（scoped），此处仅保留提示行 */
.sync-note {
  color: var(--text-2);
  font-size: 11px;
  display: inline-flex;
  align-items: center;
}
.sync-note.err {
  color: var(--danger);
  white-space: normal;
  line-height: 1.45;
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
  background: var(--accent);
}
.sync-note.warn .sync-dot {
  background: var(--warn);
  animation: sv-dot-pulse 1.6s ease-in-out infinite;
}
.sync-note.ok .sync-dot {
  background: var(--ok);
}
.sync-note.err .sync-dot {
  background: var(--danger);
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

@media (prefers-reduced-motion: reduce) {
  .lib-card.swapped::after {
    animation: none;
  }
  .sync-note.warn .sync-dot {
    animation: none;
  }
  .hint-ico,
  .hint-pop,
  .more-menu,
  .lib-inactive-bar .spinner {
    transition: none;
    animation: none;
  }
}
@media (max-width: 640px) {
  .lib-card {
    padding: 12px;
  }
  .meta-row {
    flex-wrap: wrap;
    row-gap: 3px;
  }
  .meta-key {
    flex-basis: 100%;
  }
  .meta-copy {
    margin-left: 0;
  }
}
</style>
