<script setup lang="ts">
/**
 * 视频迁移窗口（选择 → 预检 → 确认 → 进度 → 结果）
 *
 * 交互上刻意的几处取舍：
 *  ① 候选**只能按容量降序**，没有排序控件：这个功能的目的就是腾空间，
 *     允许按时间挑会让人迁一堆小文件、空间没变，却消耗了一次删除额度；
 *  ② **预检结论按 assetId 记住**（后端 verdictStore + 这里的 verdicts）。取消勾选、
 *     再加回来、分几次勾，都不会让已经核对过的项重跑云端 —— 每次云端核对都要
 *     启动一次 icloudpd（固定 9 秒起）；
 *  ③ 「开始迁移」只对**全部已核对通过**的选中项生效。只要还有没核对的选中项，
 *     主按钮就是「预检新增的 N 项」，不会把未核对的项混进删除清单；
 *  ④ 确认必须勾选知情项：删除会进「最近删除」，30 天内仍占空间，这是最容易误解的点；
 *  ⑤ 「空间未释放」只提示一次，不做「已读」状态：用户看完去 iCloud 清空即可。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  applyMigrate,
  cancelMigrateApply,
  fetchMigrateCandidates,
  fetchMigrateState,
  fetchMigrateVerdicts,
  moveMigrateFixups,
  precheckMigrate,
} from '../api/client'
import ModalShell from './base/ModalShell.vue'
import { Z } from '../utils/layers'
import { usePolling, useTicker } from '../composables/usePolling'
import { pushEscapeLayer } from '../composables/useEscapeStack'
import type { MigrateCandidate, MigrateState, MigrateVerdict } from '../types'
import MigrateCandidateList from './migrate/MigrateCandidateList.vue'
import MigrateSelectionPanel from './migrate/MigrateSelectionPanel.vue'
import MigrateResultView from './migrate/MigrateResultView.vue'
import MigrateVideoPreview from './migrate/MigrateVideoPreview.vue'
import MigrateConfirmDialog from './migrate/MigrateConfirmDialog.vue'

const props = defineProps<{
  /** 当前库名（窗口标题右侧的「当前相册」chip，与云端对齐检查窗口同款） */
  libraryName?: string
}>()

const emit = defineEmits<{
  close: []
  changed: []
}>()

/** 单批硬上限（与后端一致） */
const MAX = 100

const loading = ref(true)
const error = ref('')
const candidates = ref<MigrateCandidate[]>([])
const total = ref(0)
const totalBytes = ref(0)
const skippedNoDate = ref(0)
const minSize = ref(0)

const selected = ref<number[]>([])
const phase = ref<'select' | 'checking' | 'running' | 'done'>('select')

/**
 * id → 预检结论。
 *
 * 这是「不重复预检」的全部依据：只是取消勾选时不清空，所以才敢让「加回来」直接用。
 * 结论的权威副本在后端（verdictStore），这里只是它的镜像；重开窗口会用 /verdicts 恢复。
 */
const verdicts = ref(new Map<number, { kind: MigrateVerdict; detail?: string }>())
/** 上一次预检的实际开销：checked = 真去云端跑了，cached = 直接命中结论 */
const lastRun = ref<{ checked: number; cached: number } | null>(null)

const confirmOpen = ref(false)

const run = ref<MigrateState | null>(null)
const lastBatch = ref<{
  moved: number
  failed: { id: number; filename: string; reason: string }[]
  cloudOnly: number
} | null>(null)

/** 预览中的视频（null = 未打开） */
const previewId = ref<number | null>(null)
const previewItem = computed(() => candidates.value.find((c) => c.id === previewId.value) ?? null)

/**
 * 轮询与计时。
 *
 * 轮询：任务返回 false 即停，替代原来「每处 if 分支都记得 polling.stop()」的写法
 * （原来 poll 的 catch 里不能停、status 变了要停、close 里要停、卸载要停，四条路径各记一遍）。
 */
const polling = usePolling(
  async () => {
    try {
      const res = await fetchMigrateState()
      run.value = res.state
      if (res.state.status !== 'running') {
        lastBatch.value = res.lastBatch
          ? {
              moved: res.lastBatch.moved,
              failed: res.lastBatch.failed,
              cloudOnly: res.lastBatch.cloudOnly,
            }
          : null
        phase.value = 'done'
        emit('changed')
        return false
      }
      return true
    } catch {
      // 轮询失败不弹错：网络抖动下一次会补上，中断轮询反而让用户以为任务停了
      return true
    }
  },
  { interval: 1000 },
)

/** 预检已用秒数（纯计时，没有请求，所以用 ticker 而不是轮询） */
const { seconds: elapsed, start: startElapsed, stop: stopElapsed } = useTicker(1000)

const MIN_OPTIONS = [
  { value: 0, label: '全部' },
  { value: 50, label: '≥ 50 MB' },
  { value: 100, label: '≥ 100 MB' },
  { value: 200, label: '≥ 200 MB' },
]

const selectedItems = computed(() =>
  selected.value
    .map((id) => candidates.value.find((c) => c.id === id))
    .filter((c): c is MigrateCandidate => c !== undefined)
    .sort((a, b) => b.size - a.size),
)
const selectedBytes = computed(() => selectedItems.value.reduce((sum, c) => sum + c.size, 0))
const canSelectMore = computed(() => selected.value.length < MAX)

/** 选中但还没核对过云端的（这些才需要跑 precheck） */
const unknownIds = computed(() => selected.value.filter((id) => !verdicts.value.has(id)))
/** 选中且核对通过 */
const okIds = computed(() => selected.value.filter((id) => verdicts.value.get(id)?.kind === 'ok'))
const okItems = computed(() => selectedItems.value.filter((c) => verdicts.value.get(c.id)?.kind === 'ok'))
const okBytes = computed(() => okItems.value.reduce((sum, c) => sum + c.size, 0))
/** 选中且核对不通过（要展开说明原因的那些） */
const badItems = computed(() =>
  selectedItems.value.filter((c) => {
    const v = verdicts.value.get(c.id)
    return v !== undefined && v.kind !== 'ok'
  }),
)

/** 主按钮该做什么：全部核对通过 → 直接迁移；还有没核对的 → 只补跑那些 */
/** 选中项里是否存在「目标已存在」—— 决定要不要给那条统一处置指引（每条都带一遍会把列表撑散） */
const hasTargetConflict = computed(() =>
  badItems.value.some((c) => {
    const kind = verdicts.value.get(c.id)?.kind
    return kind === 'target-exists-same' || kind === 'target-exists-diff'
  }),
)

const primaryAction = computed<'apply' | 'precheck' | 'none'>(() => {
  if (phase.value === 'checking' || phase.value === 'running') return 'none'
  if (unknownIds.value.length > 0) return 'precheck'
  if (okIds.value.length > 0) return 'apply'
  return 'none'
})

const running = computed(() => phase.value === 'running')
const progressPct = computed(() => {
  const t = run.value?.total ?? 0
  if (t <= 0) return 0
  return Math.min(100, Math.round(((run.value?.done ?? 0) / t) * 100))
})

/**
 * 执行阶段的文案。
 *
 * 为什么要区分「启动会话」与「删除」：icloudpd 是 PyInstaller 单文件 exe，
 * 每次启动要解包并 import 一遍 Python 依赖，实测 `--version` 就要 7.6~9.3 秒。
 * 用户在「已处理 0/1」上干等十几秒，很容易以为卡死，所以把这段时间单独说出来。
 */
const stageLabel = computed(() => {
  const s = run.value
  if (!s) return '正在启动 iCloud 会话…'
  if (s.phase === 'scanning') return '正在更新索引…'
  if (s.phase === 'moving') return '正在搬到本地导入目录…'
  if (s.phase === 'deleting') {
    return (s.done ?? 0) === 0 ? '正在启动 iCloud 会话并核对云端…' : '正在删除云端原片…'
  }
  return '正在处理…'
})

/**
 * 进度卡片第二行。
 *
 * 按阶段分开写，避免把「启动会话」的解释挂到「更新索引」阶段上 ——
 * 扫描阶段显示静态文案会让用户以为卡住（这里已经有 scannedFiles/totalFiles 的真实进度）。
 */
const detailLine = computed(() => {
  const s = run.value
  if (!s) return '正在启动 iCloud 会话，约 10 秒…'
  if (s.phase === 'scanning') return s.message || '正在更新索引…'
  if (s.phase === 'deleting') return s.done === 0 ? '' : (s.current ?? '')
  return s.current ?? ''
})

/** 会话启动阶段用不确定进度条：此时确实没有可量化的进度 */
const indeterminate = computed(() => run.value?.phase === 'deleting' && (run.value?.done ?? 0) === 0)

function toggle(id: number): void {
  if (running.value || phase.value === 'checking') return
  const index = selected.value.indexOf(id)
  if (index >= 0) {
    // 取消勾选只改选择集，不动结论：再勾回来可以直接用（这正是本次要修的行为）
    selected.value = selected.value.filter((x) => x !== id)
    return
  }
  if (!canSelectMore.value) {
    error.value = `单批最多 ${MAX} 项，先迁完这批再继续`
    return
  }
  error.value = ''
  selected.value = [...selected.value, id]
}

function selectAll(): void {
  if (running.value) return
  const rest = candidates.value.filter((c) => !selected.value.includes(c.id))
  const room = MAX - selected.value.length
  const next = rest.slice(0, Math.max(0, room)).map((c) => c.id)
  if (next.length === 0) {
    error.value = `单批最多 ${MAX} 项`
    return
  }
  error.value = ''
  selected.value = [...selected.value, ...next]
}

function clearSelection(): void {
  selected.value = []
}

async function load(): Promise<void> {
  loading.value = true
  error.value = ''
  try {
    const res = await fetchMigrateCandidates(minSize.value, MAX)
    candidates.value = res.items
    total.value = res.total
    totalBytes.value = res.totalBytes
    skippedNoDate.value = res.skippedNoDate
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err)
  } finally {
    loading.value = false
  }
}

/** 恢复上次的结论（同一次会话里关窗再打开，不必重跑预检） */
async function loadVerdicts(): Promise<void> {
  try {
    const res = await fetchMigrateVerdicts()
    const next = new Map(verdicts.value)
    for (const v of res.items) next.set(v.id, { kind: v.kind, detail: v.detail })
    verdicts.value = next
  } catch {
    // 拿不到就当没有结论：最坏结果只是多点一次预检
  }
}

watch(minSize, async () => {
  // 换筛选只影响候选列表，不动已选项与结论（结论按 id 记，与筛选无关）
  await load()
})

async function doPrecheck(): Promise<void> {
  const ids = unknownIds.value
  if (ids.length === 0 || phase.value === 'checking' || running.value) return
  phase.value = 'checking'
  error.value = ''
  elapsed.value = 0
  startElapsed()
  try {
    const res = await precheckMigrate(ids)
    const next = new Map(verdicts.value)
    for (const item of res.report.items) next.set(item.id, { kind: item.kind, detail: item.detail })
    verdicts.value = next
    lastRun.value = { checked: res.report.checkedCount, cached: res.report.cachedCount }
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err)
  } finally {
    phase.value = 'select'
    stopElapsed()
  }
}

function askApply(): void {
  if (okIds.value.length === 0 || unknownIds.value.length > 0) {
    error.value = '还有选中项没核对云端，先点预检'
    return
  }
  confirmOpen.value = true
}

async function startApply(): Promise<void> {
  if (okIds.value.length === 0) return
  confirmOpen.value = false
  error.value = ''
  phase.value = 'running'
  try {
    await applyMigrate(okIds.value)
    polling.start()
  } catch (err) {
    phase.value = 'select'
    const msg = err instanceof Error ? err.message : String(err)
    error.value = msg
    // 结论过期（后端 TTL 1 小时）时，把本地镜像也清掉，让按钮回到「预检」
    if (msg.includes('预检结论')) {
      const next = new Map(verdicts.value)
      for (const id of selected.value) next.delete(id)
      verdicts.value = next
    }
  }
}

async function stopRun(): Promise<void> {
  try {
    await cancelMigrateApply()
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err)
  }
}

async function nextBatch(): Promise<void> {
  selected.value = []
  lastBatch.value = null
  phase.value = 'select'
  // 迁走的资产 source 已变 import，重拉后自然从候选里消失
  await load()
}

/**
 * 补搬：直接从结果页把「云端已删未搬成」的那几条搬掉，不回到选择页。
 *
 * 为什么要这个入口：走正常流程必须重新预检，而预检去查云端必然得到「云端未找到」
 * （云端原片在上一批就已经删了），用户会以为卡住的那几条彻底没救了。
 * 后端这条路径完全不碰云端，也就不需要任何预检结论。
 */
async function moveFixups(): Promise<void> {
  if (running.value || phase.value === 'checking') return
  error.value = ''
  phase.value = 'running'
  try {
    await moveMigrateFixups()
    polling.start()
  } catch (err) {
    phase.value = 'done'
    error.value = err instanceof Error ? err.message : String(err)
  }
}

function close(): void {
  // 迁移在后台继续，关窗只是收起；不在这里拦用户。
  // 不管是否在跑都停（原来只在 running 时停，done 状态下的空定时器没人收，靠卸载兜底）
  polling.stop()
  emit('close')
}

/**
 * Esc：先关预览，再关窗口 —— 表达成两层 ESC 栈。
 *
 * 视频预览盖在窗口里时压入一层，栈顶永远是「用户此刻最想关掉的那个」。
 * 原来靠捕获阶段 + stopPropagation，且必须在外面（照片墙/详情页）不监听时才成立，
 * 是个依赖调用顺序的约定；栈把它变成了显式声明。
 */
let popPreview: (() => void) | null = null
watch(previewId, (id) => {
  if (id != null) {
    popPreview ??= pushEscapeLayer('mv-preview', () => {
      previewId.value = null
    })
  } else {
    popPreview?.()
    popPreview = null
  }
})

onMounted(() => {
  void loadVerdicts()
})

onBeforeUnmount(() => {
  popPreview?.()
  popPreview = null
  polling.stop()
  stopElapsed()
})

void load()
</script>

<template>
  <ModalShell :z="Z.modal" name="video-migrate" @close="close">
    <section class="mv-window" role="dialog" aria-modal="true" aria-label="云端空间释放">
      <header class="mv-head">
        <div>
          <h2>云端空间释放</h2>
          <p>从 iCloud 视频里按容量挑选，删除云端原片，保留一份在本地导入目录。</p>
        </div>
        <span v-if="props.libraryName" class="mv-lib" :title="`当前相册：${props.libraryName}`">
          <span class="mv-lib-dot" aria-hidden="true" />
          <span class="mv-lib-name">{{ props.libraryName }}</span>
        </span>
        <button class="mv-close" type="button" aria-label="关闭" @click="close">×</button>
      </header>

      <!-- ========== 结果页 ========== -->
      <MigrateResultView
        v-if="phase === 'done'"
        :last-batch="lastBatch"
        :cancelled="run?.status === 'cancelled'"
        :error="error"
        :running="running"
        @move-fixups="moveFixups"
        @close="close"
        @next-batch="nextBatch"
      />

      <!-- ========== 选择 / 预检 / 执行 ========== -->
      <template v-else>
        <div class="mv-tools">
          <label class="mv-field">
            最小容量
            <select v-model.number="minSize" :disabled="running || phase === 'checking'">
              <option v-for="opt in MIN_OPTIONS" :key="opt.value" :value="opt.value">{{ opt.label }}</option>
            </select>
          </label>
          <button class="ui-btn" type="button" :disabled="running || phase === 'checking'" @click="selectAll">
            全选当前筛选
          </button>
          <button
            v-if="selected.length > 0"
            class="ui-btn ui-btn-ghost"
            type="button"
            @click="clearSelection"
          >
            清空
          </button>
          <span class="mv-counter" :class="{ full: selected.length >= MAX }"
            >已选 {{ selected.length }} / {{ MAX }}</span
          >
          <span v-if="skippedNoDate > 0" class="mv-skip">{{ skippedNoDate }} 条因缺少拍摄时间不参与</span>
        </div>

        <div class="mv-body">
          <!-- 左：候选列表 -->
          <MigrateCandidateList
            :candidates="candidates"
            :selected="selected"
            :loading="loading"
            :total="total"
            :total-bytes="totalBytes"
            :disabled="running || phase === 'checking'"
            :can-select-more="canSelectMore"
            :verdicts="verdicts"
            @toggle="toggle"
            @preview="previewId = $event"
          />

          <!-- 右：待迁移 -->
          <MigrateSelectionPanel
            :selected-items="selectedItems"
            :selected-count="selected.length"
            :max="MAX"
            :selected-bytes="selectedBytes"
            :ok-ids-count="okIds.length"
            :unknown-ids-count="unknownIds.length"
            :ok-bytes="okBytes"
            :bad-items="badItems"
            :has-target-conflict="hasTargetConflict"
            :verdicts="verdicts"
            :error="error"
            :phase="phase"
            :elapsed="elapsed"
            :primary-action="primaryAction"
            :last-run="lastRun"
            :locked="running || phase === 'checking'"
            @remove="toggle"
            @stop="stopRun"
            @precheck="doPrecheck"
            @apply="askApply"
          />
        </div>

        <!-- 执行中：盖住整窗，避免误操作 -->
        <div v-if="running" class="mv-run">
          <div class="mv-run-card">
            <div class="mv-run-title">
              <span class="mv-spin" aria-hidden="true"></span>
              已处理 {{ run?.done ?? 0 }} / {{ run?.total ?? selected.length }}
            </div>
            <div class="mv-run-bar" :class="{ indeterminate }">
              <i :style="indeterminate ? undefined : { width: `${progressPct}%` }"></i>
            </div>
            <p class="mv-run-name">{{ stageLabel }}</p>
            <p v-if="detailLine" class="mv-run-msg">{{ detailLine }}</p>
            <p class="mv-run-warn">删除云端后不可撤销，已删的条目会继续搬到本地导入目录。</p>
          </div>
        </div>
      </template>

      <!-- 预览：直接串流本机 icloud/ 里的原片，不下载、不写盘 -->
      <MigrateVideoPreview v-if="previewItem" :item="previewItem" @close="previewId = null" />

      <!-- 确认 -->
      <MigrateConfirmDialog
        v-if="confirmOpen"
        :ok-ids-count="okIds.length"
        :ok-bytes="okBytes"
        :pending-count="selected.length - okIds.length"
        @cancel="confirmOpen = false"
        @confirm="startApply"
      />
    </section>
  </ModalShell>
</template>

<style scoped>
.mv-window {
  position: relative;
  display: flex;
  flex-direction: column;
  width: min(1040px, calc(100vw - 60px));
  height: min(720px, calc(100vh - 80px));
  border: 1px solid var(--border-card);
  border-radius: 14px;
  background: var(--bg-panel);
  box-shadow: 0 20px 60px rgb(0 0 0 / 22%);
  overflow: hidden;
}
.mv-head {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  padding: 18px 22px 0;
}
/* 与 CloudDiffDialog 的 .cd-lib 同款：透明底 + 描边 + 主题色圆点 */
.mv-lib {
  margin-left: auto;
  height: 24px;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 240px;
  padding: 0 10px 0 9px;
  border: 1px solid var(--border);
  border-radius: 999px;
  color: var(--text-1);
  font-size: 12px;
  white-space: nowrap;
}
.mv-lib-dot {
  flex: 0 0 auto;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--accent);
}
.mv-lib-name {
  overflow: hidden;
  text-overflow: ellipsis;
}
.mv-head h2 {
  margin: 0;
  font-size: 15px;
  font-weight: 700;
  color: var(--text-1);
}
.mv-head p {
  margin: 3px 0 0;
  font-size: 12px;
  color: var(--text-2);
}
.mv-close {
  width: 28px;
  height: 28px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--text-2);
  font-size: 18px;
  line-height: 1;
  cursor: pointer;
}
.mv-close:hover {
  color: var(--text-1);
  background: var(--bg-hover);
}
.mv-close:focus-visible {
  outline: 2px solid var(--accent-strong);
  outline-offset: 2px;
}

.mv-tools {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 14px 22px 10px;
  flex-wrap: wrap;
}
.mv-field {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
  color: var(--text-2);
}
.mv-field select {
  height: 26px;
  padding: 0 8px;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: var(--bg-panel);
  color: var(--text-1);
  font-size: 11.5px;
  font-family: inherit;
  outline: none;
}
.mv-field select:focus-visible {
  border-color: var(--accent-strong);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent-strong) 15%, transparent);
}
.mv-counter {
  margin-left: auto;
  font-size: 11.5px;
  color: var(--text-3);
  font-variant-numeric: tabular-nums;
}
.mv-counter.full {
  color: var(--warn);
  font-weight: 600;
}
.mv-skip {
  font-size: 10.5px;
  color: var(--text-3);
}

.mv-body {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 320px;
  gap: 0;
  min-height: 0;
  flex: 1;
}

/* 执行中 */
.mv-run {
  position: absolute;
  inset: 0;
  display: grid;
  place-items: center;
  background: rgb(0 0 0 / 28%);
}
.mv-run-card {
  width: min(420px, calc(100% - 40px));
  padding: 20px 20px 18px;
  border: 1px solid var(--border-card);
  border-radius: 14px;
  background: var(--bg-panel);
  box-shadow: 0 20px 60px rgb(0 0 0 / 22%);
}
.mv-run-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--text-1);
}
.mv-run-bar {
  height: 6px;
  margin: 12px 0 10px;
  border-radius: 3px;
  background: var(--chart-idle);
  overflow: hidden;
}
.mv-run-bar > i {
  display: block;
  height: 100%;
  background: var(--accent);
  border-radius: 3px;
  transition: width 0.3s ease;
}
/* 会话启动阶段没有可量化进度：让它来回滑动，而不是停在 0% 像卡死 */
.mv-run-bar.indeterminate > i {
  width: 34%;
  animation: mv-slide 1.3s ease-in-out infinite;
}
@keyframes mv-slide {
  0% {
    transform: translateX(-110%);
  }
  100% {
    transform: translateX(320%);
  }
}
.mv-run-name {
  margin: 0;
  font-size: 11px;
  color: var(--text-2);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.mv-run-msg {
  margin: 6px 0 0;
  font-size: 10.5px;
  color: var(--text-3);
}
.mv-run-warn {
  margin: 14px 0 0;
  padding: 8px 10px;
  border: 1px solid var(--warn-line);
  border-radius: 8px;
  background: var(--warn-soft);
  color: var(--warn);
  font-size: 10.5px;
  line-height: 1.55;
}

/* 运行中：旋转环，替代「静止数字」给人的卡死错觉 */
.mv-spin {
  display: inline-block;
  width: 11px;
  height: 11px;
  margin-right: 7px;
  border: 1.5px solid color-mix(in srgb, var(--accent) 25%, transparent);
  border-top-color: var(--accent);
  border-radius: 50%;
  vertical-align: -1px;
  animation: mv-spin 0.8s linear infinite;
}
@keyframes mv-spin {
  to {
    transform: rotate(360deg);
  }
}

@media (max-width: 860px) {
  .mv-body {
    grid-template-columns: minmax(0, 1fr) 260px;
  }
}

@media (max-width: 700px) {
  .mv-window {
    width: calc(100vw - 24px);
    height: calc(100vh - 48px);
  }
  .mv-head,
  .mv-tools {
    padding-left: 16px;
    padding-right: 16px;
  }
  .mv-lib {
    max-width: 140px;
  }
  .mv-body {
    grid-template-columns: 1fr;
    grid-template-rows: minmax(180px, 1fr) minmax(0, 42%);
  }
}

@media (prefers-reduced-motion: reduce) {
  .mv-spin,
  .mv-run-bar.indeterminate > i {
    animation: none;
  }
  .mv-run-bar > i {
    transition: none;
  }
}
</style>
