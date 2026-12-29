<script setup lang="ts">
/**
 * 设置中心 · 性能与资源（弹性调度可视化 + 安全预设）
 *
 * 口径：
 * - 本页只提供「自动 / 保守 / 性能」三档安全预设切换，不提供手动并发/线程输入；
 *   环境变量覆盖仍在后端优先于预设，通过「高级配置」只读展示。
 * - 预设是机器级全局设置，所有登录用户可查看，只有超管能切换（后端 requireSuper 兜底）。
 * - 实时数字来自 tasks store 的 /api/stats.scheduler（设置页打开期间 1.5s 轮询），
 *   不在本组件里另起定时器；预设与资源画像从 /api/performance 读取，切换后写回并刷新 stats。
 * - 切换只作用于之后派发的任务，不中断运行中的任务；缩容时运行数高于新上限会自然消化。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { fetchPerformance, updatePerformancePreset } from '../../api/client'
import { useTaskStore } from '../../stores/tasks'
import type {
  PerformancePreset,
  PerformancePresetSummary,
  ResourceSnapshot,
  SchedulerSnapshot,
} from '../../types'
import { Z } from '../../utils/layers'
import { PRESET_META } from './performance/presetMeta'
import type { AdaptiveView, LiveBudgetView } from './performance/performanceTypes'
import PerformancePresets from './performance/PerformancePresets.vue'
import PerformanceOverview from './performance/PerformanceOverview.vue'
import PerformanceLiveBudget from './performance/PerformanceLiveBudget.vue'
import PerformanceAutoTune from './performance/PerformanceAutoTune.vue'
import PerformanceValves from './performance/PerformanceValves.vue'
import PerformanceAdvanced from './performance/PerformanceAdvanced.vue'

const props = withDefaults(defineProps<{ canEdit?: boolean }>(), { canEdit: false })

const tasks = useTaskStore()
const stats = computed(() => tasks.stats)

const loading = ref(true)
const loadError = ref('')
const saving = ref<PerformancePreset | null>(null)
const preset = ref<PerformancePreset | null>(null)
const resources = ref<ResourceSnapshot | null>(null)
const presetSummaries = ref<PerformancePresetSummary[]>([])

const notice = ref('')
const noticeIsError = ref(false)
let noticeTimer: number | undefined
let lastAppliedAt = 0

function flashNotice(text: string, isError = false): void {
  notice.value = text
  noticeIsError.value = isError
  if (noticeTimer) window.clearTimeout(noticeTimer)
  noticeTimer = window.setTimeout(
    () => {
      notice.value = ''
    },
    isError ? 4200 : 2400,
  )
}

onBeforeUnmount(() => {
  if (noticeTimer) window.clearTimeout(noticeTimer)
})

/** 资源画像：本页刚拉到或切换后返回的值优先，否则回落到 stats 里的同一份快照 */
const res = computed<ResourceSnapshot | null>(() => resources.value ?? stats.value?.resources ?? null)
const currentPreset = computed<PerformancePreset>(() => preset.value ?? res.value?.preset ?? 'auto')
const scheduler = computed<SchedulerSnapshot | null>(() => stats.value?.scheduler ?? null)

/** 别人切换预设后，通过 stats 轮询跟到新状态；自己刚切完的 3 秒内以 PATCH 返回为准，避免旧响应回跳 */
watch(
  () => stats.value?.resources,
  (next) => {
    if (!next) return
    if (Date.now() - lastAppliedAt < 3000 && saving.value === null) {
      if (next.preset !== preset.value) return
    }
    if (saving.value !== null) return
    if (next.preset !== currentPreset.value || !resources.value) {
      preset.value = next.preset
      resources.value = next
    }
  },
)

async function load(): Promise<void> {
  loading.value = true
  loadError.value = ''
  try {
    const data = await fetchPerformance()
    preset.value = data.preset
    resources.value = data.resources
    presetSummaries.value = data.presets
  } catch (err) {
    loadError.value = err instanceof Error ? err.message : String(err)
  } finally {
    loading.value = false
  }
  void tasks.refresh({ force: true })
}

onMounted(() => {
  void load()
  void tasks.refresh({ force: true })
})

async function choosePreset(next: PerformancePreset): Promise<void> {
  if (!props.canEdit || saving.value !== null || next === currentPreset.value) return
  saving.value = next
  try {
    const data = await updatePerformancePreset(next)
    preset.value = data.preset
    resources.value = data.resources
    if (data.presets?.length) presetSummaries.value = data.presets
    lastAppliedAt = Date.now()
    flashNotice(`已切换到「${PRESET_META[data.preset].label}」预设，对之后派发的任务生效`)
    await tasks.refresh({ force: true })
  } catch (err) {
    flashNotice(err instanceof Error ? err.message : String(err), true)
  } finally {
    saving.value = null
  }
}

/* ---------------- 实时计算预算 ---------------- */
const live = computed<LiveBudgetView>(() => {
  const s = scheduler.value
  const totalCapacity = s?.totalCapacity ?? res.value?.thumb.total ?? 0
  const running = s?.running ?? { total: 0, interactive: 0, scan: 0, thumbnailBackground: 0 }
  const waiting = s?.waiting ?? { total: 0, interactive: 0, scan: 0, thumbnailBackground: 0 }
  const waitMs = s?.waitMs ?? {
    interactive: { count: 0, totalMs: 0, maxMs: 0, lastMs: 0 },
    scan: { count: 0, totalMs: 0, maxMs: 0, lastMs: 0 },
    thumbnailBackground: { count: 0, totalMs: 0, maxMs: 0, lastMs: 0 },
  }
  const sharedCapacity = s?.sharedCapacity ?? res.value?.thumb.backgroundInitial ?? 0
  const sharedMax = s?.sharedMax ?? res.value?.thumb.backgroundMax ?? 0
  const sharedMin = s?.sharedMin ?? res.value?.thumb.backgroundMin ?? 0
  const scanMax = s?.scanMaxConcurrent ?? res.value?.scan.maxConcurrent ?? 0
  const runningTotal = running.interactive + running.scan + running.thumbnailBackground
  const sharedRunning = running.scan + running.thumbnailBackground
  return {
    hasLive: s !== null,
    totalCapacity,
    running,
    waiting,
    waitMs,
    sharedCapacity,
    sharedMax,
    sharedMin,
    scanMax,
    runningTotal,
    sharedRunning,
    idle: Math.max(0, totalCapacity - runningTotal),
    overShared: Math.max(0, sharedRunning - sharedCapacity),
  }
})

/* ---------------- 自动调节 ---------------- */
const adaptive = computed<AdaptiveView>(() => {
  const a = scheduler.value?.adaptive
  return {
    value: a?.value ?? live.value.sharedCapacity,
    min: a?.min ?? live.value.sharedMin,
    max: a?.max ?? live.value.sharedMax,
    sample: a?.lastSample ?? null,
    healthyStreak: a?.healthyStreak ?? 0,
    lastAdjustedAt: a?.lastAdjustedAt ?? 0,
  }
})

const sampleLoop = computed(() => adaptive.value.sample?.eventLoopP99Ms ?? null)
const sampleCpu = computed(() => {
  const r = adaptive.value.sample?.cpuBusyRatio
  return r == null ? null : Math.round(r * 100)
})
const sampleMem = computed(() => {
  const r = adaptive.value.sample?.freeMemoryRatio
  return r == null ? null : Math.round(r * 100)
})
const loopWarn = computed(() => sampleLoop.value != null && sampleLoop.value > 80)
const cpuWarn = computed(() => sampleCpu.value != null && sampleCpu.value > 85)
const memWarn = computed(() => sampleMem.value != null && sampleMem.value < 8)
const overloaded = computed(
  () => loopWarn.value || cpuWarn.value || memWarn.value || live.value.overShared > 0,
)

const adaptiveState = computed(() => {
  if (overloaded.value) return { text: '压力过载 · 正在降额', warn: true }
  if (adaptive.value.healthyStreak >= 3) return { text: '采样健康 · 可提升并发', warn: false }
  return { text: `健康采样中 · 连续 ${adaptive.value.healthyStreak}/3`, warn: false }
})

/* ---------------- 顶部状态 ---------------- */
const statusPill = computed(() => {
  if (!live.value.hasLive) return { text: '等待实时数据', tone: '' }
  if (overloaded.value) return { text: '正在降额', tone: 'stress' }
  if (live.value.running.interactive > 0 || live.value.waiting.interactive > 0) {
    return { text: '视口缩略图优先', tone: 'priority' }
  }
  return { text: '自动调度中', tone: '' }
})
</script>

<template>
  <div class="pt-root">
    <!-- 顶部标题 -->
    <div class="page-head">
      <div>
        <h2 class="page-title">
          性能与资源
          <span class="page-chip">弹性调度</span>
        </h2>
        <p class="page-sub">
          根据本机硬件自动分配并发预算：视口缩略图优先派发、后台任务按优先级排队、过载自动降额。日常无需手动调整并发。
        </p>
      </div>
      <span class="status-pill" :class="statusPill.tone"><i></i>{{ statusPill.text }}</span>
    </div>

    <div v-if="!canEdit" class="readonly-banner">
      当前账号为只读：可查看本机资源画像与调度状态，切换使用模式需要超级管理员。
    </div>
    <div v-if="loadError" class="error-banner">
      读取性能设置失败：{{ loadError }}
      <button type="button" class="link-btn" @click="load">重试</button>
    </div>

    <div v-if="loading && !res" class="loading-box">正在读取本机资源画像…</div>

    <template v-else>
      <!-- ① 安全预设 -->
      <section class="section">
        <div class="section-head">
          <span class="section-title">使用模式</span>
          <span class="section-hint">安全预设 · 切换即时生效，无需重启后端</span>
        </div>
        <PerformancePresets
          :can-edit="canEdit"
          :current-preset="currentPreset"
          :saving="saving"
          :preset-summaries="presetSummaries"
          :res="res"
          @choose="choosePreset"
        />
      </section>

      <!-- ② 本机概况 -->
      <section v-if="res" class="section">
        <div class="section-head">
          <span class="section-title">本机概况</span>
          <span class="section-hint">启动时识别；切换预设即时重算，无需重启</span>
        </div>
        <PerformanceOverview :res="res" />
      </section>

      <!-- ③ 实时计算预算 -->
      <section class="section">
        <div class="section-head">
          <span class="section-title">实时并发预算</span>
          <span class="section-hint">{{ live.hasLive ? '每 1.5 秒刷新' : '等待后端实时快照' }}</span>
        </div>
        <PerformanceLiveBudget :live="live" :scheduler="scheduler" :res="res" />
      </section>

      <!-- ④ 自动调节 -->
      <section class="section">
        <div class="section-head">
          <span class="section-title">自动调节</span>
          <span class="section-hint">每 3 秒采样 · 仅调整共享并发池，不改变独立安全阀</span>
        </div>
        <PerformanceAutoTune
          :adaptive="adaptive"
          :sample-loop="sampleLoop"
          :sample-cpu="sampleCpu"
          :sample-mem="sampleMem"
          :loop-warn="loopWarn"
          :cpu-warn="cpuWarn"
          :mem-warn="memWarn"
          :adaptive-state="adaptiveState"
        />
      </section>

      <!-- ⑤ 安全阀 -->
      <section class="section">
        <div class="section-head">
          <span class="section-title">独立安全阀</span>
          <span class="section-hint">固定并发上限，不参与共享并发池弹性调节</span>
        </div>
        <PerformanceValves :scheduler="scheduler" :res="res" />
      </section>

      <!-- ⑥ 高级配置 -->
      <section v-if="res" class="section">
        <PerformanceAdvanced :res="res" />
      </section>

      <p class="page-foot">
        口径：全共享弹性池 + 视口缩略图任务优先。预设选择保存在本机 meta
        数据库，切换后作用于后续派发的任务，不中断运行中任务；环境变量覆盖优先于预设。
      </p>
    </template>

    <div
      v-if="notice"
      class="pt-toast"
      :class="{ error: noticeIsError }"
      :style="{ zIndex: Z.toast + 20 }"
      role="status"
    >
      {{ notice }}
    </div>
  </div>
</template>

<style scoped>
.pt-root {
  /* 过渡别名：色值定义已提升到 web/index.html 的全局公共令牌（DESIGN.md §2）。
     保留 --pt-* 旧名指向全局令牌，避免一次性大量改动导致视觉回归；后续页面迁移时直接用全局名。 */
  --pt-card: var(--surface-card);
  --pt-card-hover: var(--surface-card-hover);
  --pt-soft: var(--surface-soft);
  --pt-card-border: var(--border-card);
  --pt-border-soft: var(--border-soft);
  --pt-accent-soft: var(--accent-soft);
  --pt-accent-ink: var(--accent-ink);
  --pt-accent-line: var(--accent-line);
  --pt-ok: var(--ok);
  --pt-ok-soft: var(--ok-soft);
  --pt-warn-ink: var(--warn);
  --pt-warn-soft: var(--warn-soft);
  --pt-warn-border: var(--warn-line);
  --pt-teal: var(--chart-scan);
  --pt-violet: var(--chart-background);
  --pt-seg-idle: var(--chart-idle);
  --pt-chip-bg: var(--chip-bg);
  --pt-chip-selected: var(--chip-selected);
  --pt-metric-bg: var(--metric-bg);
  --pt-metric-selected: var(--metric-selected);
  color: var(--text-1);
}

.page-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 14px;
}
.page-title {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0;
  font-size: 15px;
  font-weight: 700;
}
.page-chip {
  padding: 1px 7px;
  border-radius: 999px;
  background: var(--bg-field);
  color: var(--text-3);
  font-size: 10px;
  font-weight: 500;
}
.page-sub {
  margin: 5px 0 0;
  color: var(--text-2);
  font-size: 11.5px;
  line-height: 1.55;
}
.status-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
  margin-top: 2px;
  padding: 4px 9px;
  border: 1px solid color-mix(in srgb, var(--pt-ok) 24%, transparent);
  border-radius: 999px;
  background: var(--pt-ok-soft);
  color: var(--pt-ok);
  font-size: 10.5px;
  font-weight: 600;
  white-space: nowrap;
}
.status-pill i {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
}
.status-pill.priority {
  border-color: color-mix(in srgb, var(--accent) 30%, transparent);
  background: var(--pt-accent-soft);
  color: var(--pt-accent-ink);
}
.status-pill.stress {
  border-color: var(--pt-warn-border);
  background: var(--pt-warn-soft);
  color: var(--pt-warn-ink);
}

.readonly-banner,
.error-banner,
.loading-box {
  margin-bottom: 12px;
  padding: 8px 10px;
  border: 1px solid var(--pt-card-border);
  border-radius: 8px;
  background: var(--pt-soft);
  color: var(--text-2);
  font-size: 11px;
  line-height: 1.5;
}
.error-banner {
  border-color: var(--pt-warn-border);
  background: var(--pt-warn-soft);
  color: var(--pt-warn-ink);
}
.loading-box {
  padding: 24px 12px;
  text-align: center;
}
.link-btn {
  margin-left: 6px;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--accent);
  font: inherit;
  font-weight: 600;
  cursor: pointer;
}

.section {
  margin-top: 16px;
}
.section:first-of-type {
  margin-top: 0;
}
.section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 8px;
}
.section-title {
  color: var(--text-1);
  font-size: 12px;
  font-weight: 650;
}
.section-hint {
  color: var(--text-3);
  font-size: 10.5px;
}

.page-foot {
  margin-top: 14px;
  padding-top: 10px;
  border-top: 1px solid var(--pt-card-border);
  color: var(--text-3);
  font-size: 9.5px;
  line-height: 1.55;
}

.pt-toast {
  position: fixed;
  left: 50%;
  bottom: 28px;
  transform: translateX(-50%);
  max-width: min(460px, calc(100vw - 48px));
  padding: 8px 14px;
  border: 1px solid var(--border-card);
  border-radius: 8px;
  background: var(--bg-panel);
  color: var(--text-1);
  font-size: 11.5px;
  line-height: 1.45;
  box-shadow: var(--shadow);
  pointer-events: none;
}
.pt-toast.error {
  border-color: color-mix(in srgb, var(--danger) 35%, transparent);
  background: color-mix(in srgb, var(--danger) 8%, var(--bg-panel));
  color: var(--danger);
}
</style>
