<script setup lang="ts">
/**
 * 性能与资源 · ① 安全预设卡片
 *
 * 从 PerformanceTab.vue 拆出：三档预设的说明、容量指标与当前档位说明。
 * 切换请求仍由父级发 API 并维护保存态。
 */
import { computed } from 'vue'
import type { PerformancePreset, PerformancePresetSummary, ResourceSnapshot } from '../../../types'
import { PRESET_META, PRESET_ORDER } from './presetMeta'

const props = defineProps<{
  canEdit: boolean
  currentPreset: PerformancePreset
  saving: PerformancePreset | null
  presetSummaries: PerformancePresetSummary[]
  res: ResourceSnapshot | null
}>()

const emit = defineEmits<{
  choose: [preset: PerformancePreset]
}>()

const summaryMap = computed<Record<PerformancePreset, PerformancePresetSummary | undefined>>(() => {
  const map = {} as Record<PerformancePreset, PerformancePresetSummary | undefined>
  for (const p of PRESET_ORDER) map[p] = props.presetSummaries.find((s) => s.id === p)
  return map
})

/** 预设没拿到时的兜底数字：至少让当前档位能显示，不让卡片空着 */
function summaryFor(key: PerformancePreset): PerformancePresetSummary | undefined {
  const fromApi = summaryMap.value[key]
  if (fromApi) return fromApi
  if (key !== props.currentPreset || !props.res) return undefined
  return {
    id: key,
    total: props.res.thumb.total,
    sharedMin: props.res.thumb.backgroundMin,
    sharedMax: props.res.thumb.backgroundMax,
    sharedInitial: props.res.thumb.backgroundInitial,
    scanMax: props.res.scan.maxConcurrent,
    tasks: props.res.tasks.maxConcurrent,
    heavy: props.res.heavy.concurrency,
    client: props.res.client.thumbConcurrency,
  }
}

function presetMetrics(key: PerformancePreset): string[] {
  const s = summaryFor(key)
  if (!s) return []
  return [`总并发 ${s.total}`, `共享池 ${s.sharedMin}~${s.sharedMax}`, `长任务 ${s.tasks}`]
}

const presetCallout = computed(() => {
  const key = props.currentPreset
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
</script>

<template>
  <div class="preset-grid">
    <button
      v-for="key in PRESET_ORDER"
      :key="key"
      class="preset-card"
      :class="{ selected: key === currentPreset, disabled: !canEdit, saving: saving === key }"
      type="button"
      :disabled="!canEdit || saving !== null"
      :aria-pressed="key === currentPreset"
      @click="emit('choose', key)"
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
</template>

<style scoped>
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

@media (max-width: 760px) {
  .preset-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
</style>
