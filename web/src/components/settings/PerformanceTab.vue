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

const props = withDefaults(defineProps<{ canEdit?: boolean }>(), { canEdit: false })

const tasks = useTaskStore()
const stats = computed(() => tasks.stats)

const loading = ref(true)
const loadError = ref('')
const saving = ref<PerformancePreset | null>(null)
const preset = ref<PerformancePreset | null>(null)
const resources = ref<ResourceSnapshot | null>(null)
const presetSummaries = ref<PerformancePresetSummary[]>([])
const advOpen = ref(false)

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

/* ---------------- 预设卡片静态文案 ---------------- */
const PRESET_ORDER: PerformancePreset[] = ['auto', 'conservative', 'performance']
const PRESET_META: Record<PerformancePreset, { label: string; badge: string; desc: string; nav: string }> = {
  auto: {
    label: '自动',
    nav: '自动',
    badge: '推荐',
    desc: '按本机硬件自动推导并发预算，采样健康时逐步将共享并发池提升至最大上限；适合日常使用与全量同步。',
  },
  conservative: {
    label: '保守',
    nav: '保守',
    badge: '低占用',
    desc: '降低 CPU 占用，为桌面与其他程序保留余量；共享并发池上限比总并发预算少 1，为视口缩略图预留 1 个并发槽位。',
  },
  performance: {
    label: '性能',
    nav: '性能',
    badge: '高吞吐',
    desc: '适合全量同步或批量导入：总并发预算放宽 1 档，共享并发池从更高初始值起步，批量处理更快。',
  },
}

const summaryMap = computed<Record<PerformancePreset, PerformancePresetSummary | undefined>>(() => {
  const map = {} as Record<PerformancePreset, PerformancePresetSummary | undefined>
  for (const p of PRESET_ORDER) map[p] = presetSummaries.value.find((s) => s.id === p)
  return map
})

/** 预设没拿到时的兜底数字：至少让当前档位能显示，不让卡片空着 */
function summaryFor(key: PerformancePreset): PerformancePresetSummary | undefined {
  const fromApi = summaryMap.value[key]
  if (fromApi) return fromApi
  if (key !== currentPreset.value || !res.value) return undefined
  return {
    id: key,
    total: res.value.thumb.total,
    sharedMin: res.value.thumb.backgroundMin,
    sharedMax: res.value.thumb.backgroundMax,
    sharedInitial: res.value.thumb.backgroundInitial,
    scanMax: res.value.scan.maxConcurrent,
    tasks: res.value.tasks.maxConcurrent,
    heavy: res.value.heavy.concurrency,
    client: res.value.client.thumbConcurrency,
  }
}

function presetMetrics(key: PerformancePreset): string[] {
  const s = summaryFor(key)
  if (!s) return []
  return [`总并发 ${s.total}`, `共享池 ${s.sharedMin}~${s.sharedMax}`, `长任务 ${s.tasks}`]
}

const presetCallout = computed(() => {
  const key = currentPreset.value
  const s = summaryFor(key)
  if (key === 'conservative') {
    const extra =
      s && s.total > 1
        ? `总并发预算 ${s.total}（比自动少 1）；共享并发池上限 ${s.sharedMax}，比总预算少 1，为视口缩略图预留 1 个并发槽位。`
        : '总并发预算已是最小档 1；共享并发池上限同样为 1。'
    return `<b>保守</b>：${extra}扫描并发上限与长任务并发上限各降为 1。`
  }
  if (key === 'performance') {
    const detail = s
      ? `总并发预算 ${s.total}（在自动基础上放宽 1 档，为系统与界面保留 1~2 个逻辑核），共享并发池从 ${s.sharedInitial} 起步。`
      : '总并发预算在自动基础上放宽 1 档，共享并发池从更高初始值起步。'
    return `<b>性能</b>：${detail}适合全量同步或大批量导入；过载时仍受自适应降额与独立安全阀约束。`
  }
  return '<b>自动（推荐）</b>：后台任务可使用全部总并发预算；视口缩略图不固定预留槽位，但以最高优先级在下一空位优先派发。全量同步吞吐最高，日常浏览由自适应调节兜底。'
})

/* ---------------- 本机概况 ---------------- */
const TIER_LABEL: Record<string, string> = { low: '低配', medium: '中配', high: '高配' }
const tierLabel = computed(() => TIER_LABEL[res.value?.tier ?? ''] ?? '—')
const memoryGb = computed(() => {
  if (!res.value) return '—'
  return (res.value.totalMemoryMb / 1024).toFixed(1)
})
const reservedCores = computed(() => {
  if (!res.value) return 0
  return Math.max(0, res.value.cpuCores - res.value.usableCores)
})

/* ---------------- 实时计算预算 ---------------- */
const live = computed(() => {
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

const totalCells = computed(() => {
  const cap = Math.max(live.value.totalCapacity, live.value.runningTotal)
  const cells: Array<'inter' | 'scan' | 'bg' | 'idle'> = []
  for (let i = 0; i < live.value.running.interactive; i++) cells.push('inter')
  for (let i = 0; i < live.value.running.scan; i++) cells.push('scan')
  for (let i = 0; i < live.value.running.thumbnailBackground; i++) cells.push('bg')
  const idle = Math.max(0, cap - live.value.runningTotal)
  for (let i = 0; i < idle; i++) cells.push('idle')
  return cells
})

const sharedCells = computed(() => {
  // 只画当前并发上限对应的格子；只有降额后运行数临时超过新上限时，才追加斜纹“超出上限”格。
  const cap = live.value.sharedCapacity
  const total = Math.max(cap, live.value.sharedRunning)
  const cells: Array<'on' | 'over' | 'off'> = []
  for (let i = 0; i < total; i++) {
    if (i < live.value.sharedRunning) {
      cells.push(i < cap ? 'on' : 'over')
    } else {
      cells.push('off')
    }
  }
  return cells
})

function formatMs(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return '—'
  if (ms >= 1000) {
    const s = ms / 1000
    return `${Number.isInteger(s) ? s : s.toFixed(1)} s`
  }
  return `${Math.round(ms)} ms`
}

function formatAgo(ts: number | null | undefined): string {
  if (!ts) return '尚未调整'
  const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000))
  if (sec < 5) return '刚刚'
  if (sec < 60) return `${sec} 秒前`
  if (sec < 3600) return `${Math.floor(sec / 60)} 分钟前`
  return `${Math.floor(sec / 3600)} 小时前`
}

/* ---------------- 自动调节 ---------------- */
const adaptive = computed(() => {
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

const hasOverride = (name: string): boolean =>
  (res.value?.overrides ?? []).some((o) => o === name || o.startsWith(`${name}=`))

const advRows = computed(() => {
  const r = res.value
  if (!r) return []
  const presetSource = '预设推导'
  const rows: Array<{ name: string; env: string; value: string; source: string; preset: boolean }> = [
    {
      name: '资源画像档位',
      env: 'RESOURCE_PROFILE',
      value: `${r.tier}（${tierLabel.value}）`,
      source: hasOverride('RESOURCE_PROFILE') ? '环境变量覆盖' : '自动推导',
      preset: false,
    },
    {
      name: '总并发预算',
      env: 'THUMB_CONCURRENCY',
      value: String(r.thumb.total),
      source: hasOverride('THUMB_CONCURRENCY') ? '环境变量覆盖' : presetSource,
      preset: !hasOverride('THUMB_CONCURRENCY'),
    },
    {
      name: '共享并发池范围',
      env: '—',
      value: `${r.thumb.backgroundMin}~${r.thumb.backgroundMax}（初始 ${r.thumb.backgroundInitial}）`,
      source: presetSource,
      preset: true,
    },
    {
      name: '扫描并发上限',
      env: 'SCAN_CONCURRENCY',
      value: String(r.scan.maxConcurrent),
      source: hasOverride('SCAN_CONCURRENCY') ? '环境变量覆盖' : presetSource,
      preset: !hasOverride('SCAN_CONCURRENCY'),
    },
    {
      name: '长任务并发上限',
      env: 'TASK_CONCURRENCY',
      value: String(r.tasks.maxConcurrent),
      source: hasOverride('TASK_CONCURRENCY') ? '环境变量覆盖' : presetSource,
      preset: !hasOverride('TASK_CONCURRENCY'),
    },
    {
      name: '重型解码并发上限',
      env: 'HEAVY_CONCURRENCY',
      value: String(r.heavy.concurrency),
      source: hasOverride('HEAVY_CONCURRENCY') ? '环境变量覆盖' : presetSource,
      preset: !hasOverride('HEAVY_CONCURRENCY'),
    },
    {
      name: '前端缩略图请求并发',
      env: '—',
      value: String(r.client.thumbConcurrency),
      source: '派生值',
      preset: false,
    },
    {
      name: '单图 sharp 线程',
      env: '—',
      value: String(r.thumb.perJobThreads),
      source: '固定',
      preset: false,
    },
    {
      name: 'libuv 线程池',
      env: 'UV_THREADPOOL_SIZE',
      value: String(r.uvThreadpoolSize ?? '—'),
      source: hasOverride('UV_THREADPOOL_SIZE') ? '环境变量覆盖' : '自动推导',
      preset: false,
    },
  ]
  return rows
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
        <div class="preset-grid">
          <button
            v-for="key in PRESET_ORDER"
            :key="key"
            class="preset-card"
            :class="{ selected: key === currentPreset, disabled: !canEdit, saving: saving === key }"
            type="button"
            :disabled="!canEdit || saving !== null"
            :aria-pressed="key === currentPreset"
            @click="choosePreset(key)"
          >
            <div class="preset-top">
              <span class="preset-name"><i class="preset-radio"></i>{{ PRESET_META[key].label }}</span>
              <span class="preset-badge">{{ PRESET_META[key].badge }}</span>
            </div>
            <span class="preset-desc">{{ PRESET_META[key].desc }}</span>
            <div class="preset-metrics">
              <span v-for="m in presetMetrics(key)" :key="m" class="preset-metric">{{ m }}</span>
            </div>
          </button>
        </div>
        <div class="preset-callout">
          <i class="mini-dot"></i>
          <span v-html="presetCallout"></span>
        </div>
      </section>

      <!-- ② 本机概况 -->
      <section v-if="res" class="section">
        <div class="section-head">
          <span class="section-title">本机概况</span>
          <span class="section-hint">启动时识别；切换预设即时重算，无需重启</span>
        </div>
        <div class="overview-grid">
          <div class="stat-card">
            <span class="stat-label">逻辑 CPU</span>
            <span class="stat-value">{{ res.cpuCores }} <small class="stat-unit">核</small></span>
            <span class="stat-note">
              {{ reservedCores > 0 ? `自动预留 ${reservedCores} 核给系统与界面` : '核心全部可用' }}
            </span>
          </div>
          <div class="stat-card">
            <span class="stat-label">物理内存</span>
            <span class="stat-value"
              >{{ Math.round(res.totalMemoryMb / 1024) }} <small class="stat-unit">GB</small></span
            >
            <span class="stat-note">约 {{ memoryGb }} GB 可用</span>
          </div>
          <div class="stat-card">
            <span class="stat-label">资源画像档位</span>
            <span class="stat-value"
              >{{ tierLabel }} <span class="tier-badge">{{ res.tier }}</span></span
            >
            <span class="stat-note"
              >{{ res.cpuCores }} 核 / {{ Math.round(res.totalMemoryMb / 1024) }}GB 档位</span
            >
          </div>
          <div class="stat-card">
            <span class="stat-label">前端缩略图请求并发</span>
            <span class="stat-value"
              >{{ res.client.thumbConcurrency }} <small class="stat-unit">个请求</small></span
            >
            <span class="stat-note">浏览器侧缩略图请求并发上限</span>
          </div>
        </div>
        <div class="derived-line">
          <span class="derived-chip"
            >单图 sharp 线程：<b>{{ res.thumb.perJobThreads }}</b></span
          >
          <span class="derived-chip"
            >ffmpeg 线程：视口 / 后台预热 <b>{{ res.heavy.ffmpegThreadsInteractive }}</b> /
            <b>{{ res.heavy.ffmpegThreadsBackground }}</b></span
          >
          <span class="derived-chip"
            >libuv 线程池：<b>{{ res.uvThreadpoolSize ?? '—' }}</b></span
          >
          <span class="derived-chip"
            >目录遍历 / stat / 探测：<b
              >{{ res.scan.walkConcurrency }} / {{ res.scan.statConcurrency }} /
              {{ res.scan.probeConcurrency }}</b
            ></span
          >
        </div>
      </section>

      <!-- ③ 实时计算预算 -->
      <section class="section">
        <div class="section-head">
          <span class="section-title">实时并发预算</span>
          <span class="section-hint">{{ live.hasLive ? '每 1.5 秒刷新' : '等待后端实时快照' }}</span>
        </div>

        <div class="budget-card">
          <div class="budget-top">
            <div class="budget-head">
              <div class="budget-title-row">
                <svg viewBox="0 0 16 16" aria-hidden="true">
                  <rect x="2" y="3.2" width="12" height="9.6" rx="2"></rect>
                  <path d="M5 6.2h6M5 8.4h3.5"></path>
                </svg>
                <span>共享并发池</span>
                <span class="budget-title-sub">扫描与全库缩略图预热共用</span>
              </div>
              <span class="priority-chip">视口缩略图任务优先 · 不固定预留槽位</span>
            </div>

            <div class="budget-overview">
              <div class="budget-hero">
                <span class="hero-label">当前并发上限</span>
                <div class="hero-value-row">
                  <span class="hero-value">{{ live.sharedCapacity }}</span>
                  <span class="hero-unit">个任务</span>
                  <span class="hero-max">最大 {{ live.sharedMax }}</span>
                </div>
                <div class="budget-sub">
                  弹性范围 {{ live.sharedMin }}~{{ live.sharedMax }} · 初始
                  {{ res?.thumb.backgroundInitial ?? '—' }} · 采样健康时逐步提升
                </div>
              </div>
              <div class="budget-side">
                <div class="budget-side-item">
                  <span>总并发预算</span><b>{{ live.totalCapacity }}</b>
                </div>
                <div class="budget-side-item">
                  <span>扫描并发上限</span><b>{{ live.scanMax }}</b>
                </div>
                <div class="budget-side-item">
                  <span>重型解码上限</span>
                  <b>{{ scheduler?.heavy.limit ?? res?.heavy.concurrency ?? '—' }}</b>
                </div>
                <div class="budget-side-item">
                  <span>长任务上限</span>
                  <b>{{ scheduler?.tasks.limit ?? res?.tasks.maxConcurrent ?? '—' }}</b>
                </div>
              </div>
            </div>
          </div>

          <div class="budget-body">
            <div class="bar-block">
              <div class="bar-label">
                <span>总并发占用（视口缩略图 + 扫描 + 全库缩略图预热）</span>
                <b
                  >运行 {{ live.runningTotal }} / {{ live.totalCapacity
                  }}{{ live.hasLive && live.idle > 0 ? ` · 空闲 ${live.idle}` : '' }}</b
                >
              </div>
              <div class="seg-bar">
                <span v-for="(seg, idx) in totalCells" :key="`t-${idx}`" class="seg" :class="seg"></span>
              </div>
              <div class="legend">
                <span class="legend-item"><i class="legend-dot inter"></i>视口缩略图</span>
                <span class="legend-item"><i class="legend-dot scan"></i>扫描</span>
                <span class="legend-item"><i class="legend-dot bg"></i>全库缩略图预热</span>
                <span class="legend-item"><i class="legend-dot idle"></i>空闲 / 未占用</span>
              </div>
            </div>

            <div class="bar-block">
              <div class="bar-label">
                <span>共享池占用（扫描 + 全库缩略图预热，不含视口缩略图）</span>
                <b>运行 {{ live.sharedRunning }} / 当前上限 {{ live.sharedCapacity }}</b>
              </div>
              <div class="seg-bar">
                <span
                  v-for="(seg, idx) in sharedCells"
                  :key="`s-${idx}`"
                  class="seg"
                  :class="`shared-${seg}`"
                ></span>
              </div>
              <div class="shared-caption" :class="{ warn: live.overShared > 0 }">
                <template v-if="live.overShared > 0">
                  共享池运行中 <b>{{ live.sharedRunning }}</b> 个，高于新上限
                  <b>{{ live.sharedCapacity }}</b>：
                  不抢占运行中任务，待其自然结束后按新上限派发（斜纹格表示超出新上限、待消化）。
                </template>
                <template v-else>
                  共享池当前运行 <b>{{ live.sharedRunning }}</b> 个，当前上限
                  <b>{{ live.sharedCapacity }}</b>（最大 {{ live.sharedMax }}）。
                  视口缩略图不占用共享池并发，仅受总并发预算 {{ live.totalCapacity }} 约束。
                </template>
              </div>
            </div>

            <div class="task-rows">
              <div class="task-row">
                <div class="task-top">
                  <span class="task-name"><i class="task-dot inter"></i>视口缩略图</span>
                  <span class="task-priority">最高优先</span>
                </div>
                <div class="task-nums">
                  <span
                    >运行 <b>{{ live.running.interactive }}</b></span
                  >
                  <span class="waiting" :class="{ alert: live.waiting.interactive > 0 }"
                    >等待 <b>{{ live.waiting.interactive }}</b></span
                  >
                </div>
                <div class="task-note">
                  为当前视口内未命中缩略图缓存的资产按需生成；下一空位优先派发，不抢占运行中任务
                </div>
              </div>
              <div class="task-row">
                <div class="task-top">
                  <span class="task-name"><i class="task-dot scan"></i>照片库扫描</span>
                  <span class="task-priority">第二优先</span>
                </div>
                <div class="task-nums">
                  <span
                    >运行 <b>{{ live.running.scan }}</b></span
                  >
                  <span class="waiting" :class="{ alert: live.waiting.scan > 0 }"
                    >等待 <b>{{ live.waiting.scan }}</b></span
                  >
                </div>
                <div class="task-note">
                  与全库缩略图预热共享弹性池；空闲并发优先派发给扫描；同一照片库的扫描串行
                </div>
              </div>
              <div class="task-row">
                <div class="task-top">
                  <span class="task-name"><i class="task-dot bg"></i>全库缩略图预热</span>
                  <span class="task-priority">最低 · 可让路</span>
                </div>
                <div class="task-nums">
                  <span
                    >运行 <b>{{ live.running.thumbnailBackground }}</b></span
                  >
                  <span class="waiting" :class="{ alert: live.waiting.thumbnailBackground > 0 }"
                    >等待 <b>{{ live.waiting.thumbnailBackground }}</b></span
                  >
                </div>
                <div class="task-note">
                  全量同步或导入完成并结束扫描后，为整库未命中缓存的资产批量补齐缩略图；使用共享池剩余并发，过载时自适应降额
                </div>
              </div>
            </div>

            <div class="wait-strip">
              <div class="wait-tile" :class="{ warn: live.waitMs.interactive.lastMs >= 1000 }">
                <span class="wait-name">视口缩略图 · 调度等待</span>
                <span class="wait-val"
                  >最近 <b>{{ formatMs(live.waitMs.interactive.lastMs) }}</b> · 最大
                  <b>{{ formatMs(live.waitMs.interactive.maxMs) }}</b></span
                >
              </div>
              <div class="wait-tile" :class="{ warn: live.waitMs.scan.lastMs >= 2000 }">
                <span class="wait-name">照片库扫描 · 调度等待</span>
                <span class="wait-val"
                  >最近 <b>{{ formatMs(live.waitMs.scan.lastMs) }}</b> · 最大
                  <b>{{ formatMs(live.waitMs.scan.maxMs) }}</b></span
                >
              </div>
              <div class="wait-tile" :class="{ warn: live.waitMs.thumbnailBackground.lastMs >= 2000 }">
                <span class="wait-name">全库缩略图预热 · 调度等待</span>
                <span class="wait-val"
                  >最近 <b>{{ formatMs(live.waitMs.thumbnailBackground.lastMs) }}</b> · 最大
                  <b>{{ formatMs(live.waitMs.thumbnailBackground.maxMs) }}</b></span
                >
              </div>
            </div>
          </div>
        </div>
      </section>

      <!-- ④ 自动调节 -->
      <section class="section">
        <div class="section-head">
          <span class="section-title">自动调节</span>
          <span class="section-hint">每 3 秒采样 · 仅调整共享并发池，不改变独立安全阀</span>
        </div>
        <div class="adaptive-card">
          <div class="adaptive-top">
            <span class="adaptive-title">共享池自适应并发上限：{{ adaptive.value }}</span>
            <span class="adaptive-state" :class="{ warn: adaptiveState.warn }">{{ adaptiveState.text }}</span>
          </div>
          <div class="adaptive-summary">
            当前 {{ adaptive.value }}（范围 {{ adaptive.min }}~{{ adaptive.max }}）· 连续健康采样
            {{ adaptive.healthyStreak }} 次 · 上次调整：{{ formatAgo(adaptive.lastAdjustedAt) }}
          </div>
          <div class="sample-grid">
            <div class="sample-tile" :class="{ warn: loopWarn }">
              <span class="sample-label">事件循环延迟 P99</span>
              <span class="sample-value"
                >{{ sampleLoop == null ? '—' : Math.round(sampleLoop) }} <small>ms</small></span
              >
              <span class="sample-note">过载 &gt;80 ms · 健康 &lt;30 ms</span>
            </div>
            <div class="sample-tile" :class="{ warn: cpuWarn }">
              <span class="sample-label">整机 CPU 使用率</span>
              <span class="sample-value">{{ sampleCpu == null ? '—' : sampleCpu }} <small>%</small></span>
              <span class="sample-note">过载 &gt;85% · 健康 &lt;70%</span>
            </div>
            <div class="sample-tile" :class="{ warn: memWarn }">
              <span class="sample-label">系统可用内存占比</span>
              <span class="sample-value">{{ sampleMem == null ? '—' : sampleMem }} <small>%</small></span>
              <span class="sample-note">低于 8% 立即降额</span>
            </div>
          </div>
          <p class="adaptive-rule">
            任一过载信号 → 共享池并发上限 <b>-1</b>（下限 1）；连续 3 次健康采样且距上次调整 ≥ 6 秒 →
            <b>+1</b>（上限见预设）。
            降额不抢占运行中任务；运行数高于新上限时先自然消化，再按新上限派发。视口缩略图优先策略、重型解码与长任务上限不受自适应调节影响。
          </p>
        </div>
      </section>

      <!-- ⑤ 安全阀 -->
      <section class="section">
        <div class="section-head">
          <span class="section-title">独立安全阀</span>
          <span class="section-hint">固定并发上限，不参与共享并发池弹性调节</span>
        </div>
        <div class="valve-grid">
          <div class="valve-card">
            <div>
              <div class="valve-name">重型解码（HEIC / 视频抽帧）</div>
              <div class="valve-desc">
                单任务内存占用波动较大，限制同时运行数；视口缩略图请求优先于全库预热排队。
              </div>
            </div>
            <div class="valve-nums">
              <div class="valve-limit">
                {{ scheduler?.heavy.limit ?? res?.heavy.concurrency ?? '—' }} <small>并发上限</small>
              </div>
              <div class="valve-live">
                运行 {{ scheduler?.heavy.running ?? 0 }} · 等待 {{ scheduler?.heavy.waiting ?? 0 }}
              </div>
            </div>
          </div>
          <div class="valve-card">
            <div>
              <div class="valve-name">长任务（同步 / 导入 / 对齐 / 迁移）</div>
              <div class="valve-desc">
                跨照片库的全局并发上限；同一照片库内互斥，达到上限后排队等待，不拒绝任务。
              </div>
            </div>
            <div class="valve-nums">
              <div class="valve-limit">
                {{ scheduler?.tasks.limit ?? res?.tasks.maxConcurrent ?? '—' }} <small>并发上限</small>
              </div>
              <div class="valve-live">
                运行 {{ scheduler?.tasks.running ?? 0 }} · 等待 {{ scheduler?.tasks.waiting ?? 0 }}
              </div>
            </div>
          </div>
        </div>
      </section>

      <!-- ⑥ 高级配置 -->
      <section v-if="res" class="section">
        <div class="dev-card" :class="{ open: advOpen }">
          <button class="dev-head" type="button" :aria-expanded="advOpen" @click="advOpen = !advOpen">
            <span class="dev-title-wrap">
              <span class="dev-title">高级配置</span>
              <span class="dev-badge">只读 · 环境变量覆盖</span>
            </span>
            <span class="dev-head-right">
              <span>{{
                res.overrides.length > 0 ? `${res.overrides.length} 项环境变量覆盖` : '当前无覆盖'
              }}</span>
              <svg class="chev" viewBox="0 0 12 12" aria-hidden="true">
                <path d="m3 4.5 3 3 3-3"></path>
              </svg>
            </span>
          </button>
          <div v-show="advOpen" class="dev-body">
            <div class="env-note">
              页面不提供手动修改并发与线程数：预设与资源画像已覆盖绝大多数场景。若在
              <code>.env</code>
              中显式设置环境变量，其优先级高于预设；对应行标记为「环境变量覆盖」，修改后需重启后端。
            </div>
            <table class="env-table">
              <thead>
                <tr>
                  <th>项目</th>
                  <th>环境变量</th>
                  <th>当前值</th>
                  <th>来源</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="row in advRows" :key="row.name">
                  <td>{{ row.name }}</td>
                  <td>
                    <span class="env-name">{{ row.env }}</span>
                  </td>
                  <td class="env-val">{{ row.value }}</td>
                  <td>
                    <span class="env-source" :class="{ preset: row.preset }">{{ row.source }}</span>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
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
  --pt-seg-shared: var(--chart-shared);
  --pt-seg-stripe-a: var(--chart-stripe-a);
  --pt-seg-stripe-b: var(--chart-stripe-b);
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

/* ① 安全预设 */
.preset-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
}
.preset-card {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 11px 11px;
  border: 1px solid var(--pt-card-border);
  border-radius: 10px;
  background: var(--pt-card);
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
  transition:
    border-color 0.16s ease,
    background 0.16s ease,
    box-shadow 0.16s ease;
}
.preset-card:hover:not(:disabled) {
  border-color: color-mix(in srgb, var(--accent) 35%, var(--pt-card-border));
  background: var(--pt-card-hover);
}
.preset-card.selected {
  border-color: var(--pt-accent-line);
  background: linear-gradient(
    145deg,
    color-mix(in srgb, var(--accent) 6%, var(--pt-card)) 0%,
    var(--pt-accent-soft) 100%
  );
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent) 10%, transparent);
}
.preset-card.disabled {
  cursor: not-allowed;
  opacity: 0.72;
}
.preset-card.saving {
  opacity: 0.65;
}
.preset-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
.preset-name {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  font-weight: 700;
}
.preset-radio {
  width: 12px;
  height: 12px;
  flex-shrink: 0;
  box-sizing: border-box;
  border: 1.5px solid color-mix(in srgb, var(--text-3) 55%, transparent);
  border-radius: 50%;
  background: var(--bg-panel);
  position: relative;
}
.preset-card.selected .preset-radio {
  border-color: var(--accent);
}
.preset-card.selected .preset-radio::after {
  content: '';
  position: absolute;
  inset: 2.5px;
  border-radius: 50%;
  background: var(--accent);
}
.preset-badge {
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--pt-chip-bg);
  color: var(--text-3);
  font-size: 9.5px;
  font-weight: 600;
  white-space: nowrap;
}
.preset-card.selected .preset-badge {
  background: var(--pt-chip-selected);
  color: var(--pt-accent-ink);
}
.preset-desc {
  color: var(--text-2);
  font-size: 10.5px;
  line-height: 1.5;
  min-height: 31px;
}
.preset-metrics {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  margin-top: 1px;
}
.preset-metric {
  padding: 2px 5px;
  border-radius: 5px;
  background: var(--pt-metric-bg);
  color: var(--text-2);
  font-size: 9.5px;
  white-space: nowrap;
}
.preset-card.selected .preset-metric {
  background: var(--pt-metric-selected);
  color: var(--pt-accent-ink);
}
.preset-callout {
  display: flex;
  align-items: flex-start;
  gap: 7px;
  margin-top: 8px;
  padding: 8px 10px;
  border: 1px solid color-mix(in srgb, var(--accent) 20%, var(--pt-card-border));
  border-radius: 8px;
  background: color-mix(in srgb, var(--accent) 5%, var(--pt-card));
  color: var(--text-2);
  font-size: 10.5px;
  line-height: 1.55;
}
.preset-callout :deep(b) {
  color: var(--pt-accent-ink);
  font-weight: 650;
}
.preset-callout .mini-dot {
  width: 6px;
  height: 6px;
  flex-shrink: 0;
  margin-top: 4px;
  border-radius: 50%;
  background: var(--accent);
}

/* ② 本机概况 */
.overview-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 8px;
}
.stat-card {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 9px 10px;
  border: 1px solid var(--pt-card-border);
  border-radius: 10px;
  background: var(--pt-card);
}
.stat-label {
  color: var(--text-3);
  font-size: 10px;
}
.stat-value {
  display: flex;
  align-items: baseline;
  gap: 4px;
  color: var(--text-1);
  font-size: 17px;
  font-weight: 700;
  line-height: 1.15;
}
.stat-unit {
  color: var(--text-2);
  font-size: 10px;
  font-weight: 500;
}
.tier-badge {
  padding: 1px 6px;
  border-radius: 5px;
  background: var(--pt-accent-soft);
  color: var(--pt-accent-ink);
  font-size: 10px;
  font-weight: 600;
}
.stat-note {
  color: var(--text-3);
  font-size: 9.5px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.derived-line {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  margin-top: 7px;
}
.derived-chip {
  padding: 3px 7px;
  border: 1px solid var(--pt-border-soft);
  border-radius: 6px;
  background: var(--pt-soft);
  color: var(--text-3);
  font-size: 9.5px;
}
.derived-chip b {
  color: var(--text-2);
  font-weight: 600;
}

/* ③ 实时并发预算 */
.budget-card {
  overflow: hidden;
  border: 1px solid var(--pt-card-border);
  border-radius: 10px;
  background: var(--pt-card);
}
.budget-top {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 11px 14px 12px;
  background: color-mix(in srgb, var(--accent) 4%, var(--pt-card));
}
.budget-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.budget-title-row {
  display: flex;
  align-items: center;
  gap: 7px;
  flex-wrap: wrap;
  color: var(--text-1);
  font-size: 11.5px;
  font-weight: 650;
}
.budget-title-row svg {
  width: 14px;
  height: 14px;
  fill: none;
  stroke: var(--accent);
  stroke-width: 1.5;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.budget-title-sub {
  color: var(--text-3);
  font-size: 10px;
  font-weight: 500;
}
.budget-overview {
  display: flex;
  align-items: stretch;
  justify-content: space-between;
  gap: 16px;
}
.budget-hero {
  min-width: 0;
  flex: 1;
  display: flex;
  flex-direction: column;
  justify-content: center;
}
.hero-label {
  color: var(--text-3);
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.2px;
}
.hero-value-row {
  display: flex;
  align-items: baseline;
  gap: 6px;
  margin-top: 4px;
  flex-wrap: wrap;
}
.hero-value {
  color: var(--text-1);
  font-size: 28px;
  font-weight: 700;
  line-height: 1;
}
.hero-unit {
  color: var(--text-2);
  font-size: 11.5px;
  font-weight: 500;
}
.hero-max {
  display: inline-flex;
  align-items: center;
  align-self: center;
  margin-left: 2px;
  padding: 2px 7px;
  border: 1px solid var(--pt-border-soft);
  border-radius: 999px;
  background: var(--pt-card);
  color: var(--text-2);
  font-size: 9.5px;
  font-weight: 600;
}
.budget-sub {
  margin-top: 5px;
  color: var(--text-3);
  font-size: 9.5px;
  line-height: 1.45;
}
.budget-side {
  flex: 0 0 244px;
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 6px;
  padding-left: 16px;
  border-left: 1px solid var(--pt-border-soft);
}
.budget-side-item {
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 3px;
  min-width: 0;
  padding: 6px 8px;
  border: 1px solid var(--pt-border-soft);
  border-radius: 7px;
  background: var(--pt-card);
  color: var(--text-3);
  font-size: 9.5px;
  line-height: 1.2;
}
.budget-side-item span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.budget-side-item b {
  color: var(--text-1);
  font-size: 13px;
  font-weight: 650;
  line-height: 1.1;
}
.priority-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 7px;
  border-radius: 5px;
  background: var(--pt-accent-soft);
  color: var(--pt-accent-ink);
  font-size: 9.5px;
  font-weight: 600;
  line-height: 1.3;
  white-space: nowrap;
}
.budget-body {
  padding: 10px 12px 11px;
  border-top: 1px solid var(--pt-border-soft);
}
.bar-block + .bar-block {
  margin-top: 9px;
}
.bar-label {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 4px;
  color: var(--text-3);
  font-size: 9.5px;
}
.bar-label b {
  color: var(--text-2);
  font-weight: 600;
}
.seg-bar {
  display: flex;
  gap: 4px;
}
.seg {
  flex: 1;
  height: 10px;
  border-radius: 3px;
  background: var(--pt-seg-idle);
  min-width: 4px;
}
.seg.inter {
  background: var(--accent);
}
.seg.scan {
  background: var(--pt-teal);
}
.seg.bg {
  background: var(--pt-violet);
}
.seg.idle {
  background: var(--pt-seg-idle);
}
.seg.shared-on {
  background: var(--pt-seg-shared);
}
.seg.shared-over {
  background: repeating-linear-gradient(
    135deg,
    var(--pt-seg-stripe-a),
    var(--pt-seg-stripe-a) 3px,
    var(--pt-seg-stripe-b) 3px,
    var(--pt-seg-stripe-b) 6px
  );
}
.seg.shared-off {
  background: var(--pt-seg-idle);
}
.legend {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  margin-top: 5px;
  color: var(--text-3);
  font-size: 9.5px;
}
.legend-item {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.legend-dot {
  width: 7px;
  height: 7px;
  border-radius: 2px;
  background: color-mix(in srgb, var(--text-3) 45%, transparent);
}
.legend-dot.inter {
  background: var(--accent);
}
.legend-dot.scan {
  background: var(--pt-teal);
}
.legend-dot.bg {
  background: var(--pt-violet);
}
.legend-dot.idle {
  background: var(--pt-seg-idle);
  border: 1px solid var(--pt-card-border);
}
.shared-caption {
  margin-top: 5px;
  color: var(--text-3);
  font-size: 9.5px;
  line-height: 1.5;
}
.shared-caption b {
  color: var(--text-2);
}
.shared-caption.warn {
  color: var(--pt-warn-ink);
}
.shared-caption.warn b {
  color: var(--pt-warn-ink);
}
.task-rows {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 7px;
  margin-top: 10px;
}
.task-row {
  padding: 8px 9px;
  border: 1px solid var(--pt-border-soft);
  border-radius: 8px;
  background: var(--pt-card);
}
.task-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 5px;
}
.task-name {
  display: flex;
  align-items: center;
  gap: 5px;
  color: var(--text-1);
  font-size: 10.5px;
  font-weight: 650;
  white-space: nowrap;
}
.task-dot {
  width: 6px;
  height: 6px;
  flex-shrink: 0;
  border-radius: 50%;
}
.task-dot.inter {
  background: var(--accent);
}
.task-dot.scan {
  background: var(--pt-teal);
}
.task-dot.bg {
  background: var(--pt-violet);
}
.task-priority {
  color: var(--text-3);
  font-size: 9px;
  white-space: nowrap;
}
.task-nums {
  display: flex;
  align-items: baseline;
  gap: 8px;
  margin-top: 5px;
  color: var(--text-3);
  font-size: 9.5px;
}
.task-nums b {
  color: var(--text-1);
  font-size: 14px;
  font-weight: 700;
}
.task-nums .waiting.alert b {
  color: var(--pt-warn-ink);
}
.task-note {
  margin-top: 4px;
  color: var(--text-3);
  font-size: 9px;
  line-height: 1.45;
}
.wait-strip {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 7px;
  margin-top: 8px;
  padding-top: 9px;
  border-top: 1px dashed var(--pt-card-border);
}
.wait-tile {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 6px 8px;
  border-radius: 7px;
  background: var(--pt-soft);
}
.wait-tile.warn {
  background: var(--pt-warn-soft);
}
.wait-name {
  color: var(--text-3);
  font-size: 9px;
}
.wait-val {
  color: var(--text-2);
  font-size: 10px;
}
.wait-val b {
  color: var(--text-1);
  font-weight: 650;
}
.wait-tile.warn .wait-val b {
  color: var(--pt-warn-ink);
}

/* ④ 自动调节 */
.adaptive-card {
  padding: 10px 12px 11px;
  border: 1px solid var(--pt-card-border);
  border-radius: 10px;
  background: var(--pt-card);
}
.adaptive-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.adaptive-title {
  color: var(--text-1);
  font-size: 11.5px;
  font-weight: 650;
}
.adaptive-state {
  padding: 2px 7px;
  border-radius: 999px;
  background: var(--pt-ok-soft);
  color: var(--pt-ok);
  font-size: 9.5px;
  font-weight: 600;
  white-space: nowrap;
}
.adaptive-state.warn {
  background: var(--pt-warn-soft);
  color: var(--pt-warn-ink);
}
.adaptive-summary {
  margin-top: 4px;
  color: var(--text-2);
  font-size: 10px;
  line-height: 1.5;
}
.sample-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 7px;
  margin-top: 8px;
}
.sample-tile {
  padding: 7px 8px;
  border: 1px solid var(--pt-border-soft);
  border-radius: 8px;
  background: var(--pt-card);
}
.sample-tile.warn {
  border-color: var(--pt-warn-border);
  background: color-mix(in srgb, var(--pt-warn-soft) 55%, var(--pt-card));
}
.sample-label {
  display: block;
  color: var(--text-3);
  font-size: 9px;
}
.sample-value {
  display: flex;
  align-items: baseline;
  gap: 3px;
  margin-top: 2px;
  color: var(--text-1);
  font-size: 14px;
  font-weight: 700;
}
.sample-tile.warn .sample-value {
  color: var(--pt-warn-ink);
}
.sample-value small {
  color: var(--text-2);
  font-size: 9.5px;
  font-weight: 500;
}
.sample-note {
  display: block;
  margin-top: 2px;
  color: var(--text-3);
  font-size: 8.8px;
}
.adaptive-rule {
  margin: 8px 0 0;
  padding-top: 7px;
  border-top: 1px dashed var(--pt-card-border);
  color: var(--text-3);
  font-size: 9.5px;
  line-height: 1.55;
}
.adaptive-rule b {
  color: var(--text-2);
}

/* ⑤ 安全阀 */
.valve-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}
.valve-card {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  padding: 9px 11px;
  border: 1px solid var(--pt-card-border);
  border-radius: 10px;
  background: var(--pt-card);
}
.valve-name {
  color: var(--text-1);
  font-size: 10.5px;
  font-weight: 650;
}
.valve-desc {
  margin-top: 3px;
  color: var(--text-3);
  font-size: 9.5px;
  line-height: 1.45;
}
.valve-nums {
  flex-shrink: 0;
  text-align: right;
}
.valve-limit {
  color: var(--text-1);
  font-size: 15px;
  font-weight: 700;
  line-height: 1.1;
}
.valve-limit small {
  color: var(--text-3);
  font-size: 9px;
  font-weight: 500;
}
.valve-live {
  margin-top: 3px;
  color: var(--text-3);
  font-size: 9px;
  white-space: nowrap;
}

/* ⑥ 高级配置 */
.dev-card {
  overflow: hidden;
  border: 1px solid var(--pt-card-border);
  border-radius: 10px;
  background: var(--pt-card);
}
.dev-head {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 12px;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.dev-head:hover {
  background: var(--pt-soft);
}
.dev-title-wrap {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}
.dev-title {
  color: var(--text-1);
  font-size: 11.5px;
  font-weight: 650;
}
.dev-badge {
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--pt-chip-bg);
  color: var(--text-3);
  font-size: 9.5px;
  white-space: nowrap;
}
.dev-head-right {
  display: flex;
  align-items: center;
  gap: 8px;
  color: var(--text-3);
  font-size: 10px;
  white-space: nowrap;
}
.chev {
  width: 12px;
  height: 12px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.6;
  stroke-linecap: round;
  stroke-linejoin: round;
  transition: transform 0.18s ease;
}
.dev-card.open .chev {
  transform: rotate(180deg);
}
.dev-body {
  padding: 2px 12px 11px;
  border-top: 1px solid var(--pt-border-soft);
}
.env-note {
  margin: 8px 0 6px;
  padding: 7px 9px;
  border: 1px solid color-mix(in srgb, var(--accent) 20%, var(--pt-card-border));
  border-radius: 8px;
  background: color-mix(in srgb, var(--accent) 5%, var(--pt-card));
  color: var(--text-2);
  font-size: 9.5px;
  line-height: 1.5;
}
.env-note code {
  padding: 1px 4px;
  border-radius: 3px;
  background: var(--pt-chip-bg);
  font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
  font-size: 9px;
}
.env-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 10px;
}
.env-table th {
  padding: 5px 6px;
  border-bottom: 1px solid var(--pt-card-border);
  color: var(--text-3);
  font-weight: 600;
  text-align: left;
  white-space: nowrap;
}
.env-table td {
  padding: 5px 6px;
  border-bottom: 1px solid var(--pt-border-soft);
  color: var(--text-2);
  vertical-align: middle;
}
.env-table tr:last-child td {
  border-bottom: 0;
}
.env-name {
  padding: 2px 5px;
  border-radius: 4px;
  background: var(--pt-chip-bg);
  color: var(--text-1);
  font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
  font-size: 9.3px;
}
.env-val {
  color: var(--text-1);
  font-weight: 650;
}
.env-source {
  display: inline-flex;
  align-items: center;
  padding: 2px 6px;
  border-radius: 999px;
  background: var(--pt-chip-bg);
  color: var(--text-3);
  font-size: 9px;
  white-space: nowrap;
}
.env-source.preset {
  background: var(--pt-accent-soft);
  color: var(--pt-accent-ink);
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

@media (max-width: 760px) {
  .preset-grid,
  .overview-grid,
  .task-rows,
  .wait-strip,
  .sample-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .budget-overview {
    flex-direction: column;
    gap: 10px;
  }
  .budget-side {
    flex: auto;
    width: 100%;
    padding-top: 10px;
    padding-left: 0;
    border-top: 1px solid var(--pt-border-soft);
    border-left: 0;
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .valve-grid {
    grid-template-columns: 1fr;
  }
}
</style>
