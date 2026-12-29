<script setup lang="ts">
/**
 * 性能与资源 · ④ 自动调节
 *
 * 从 PerformanceTab.vue 拆出：共享池自适应上限、健康采样三指标与调节规则。
 * 采样数据与过载判定由父级统一维护后传入。
 */
import type { AdaptiveView } from './performanceTypes'

defineProps<{
  adaptive: AdaptiveView
  sampleLoop: number | null
  sampleCpu: number | null
  sampleMem: number | null
  loopWarn: boolean
  cpuWarn: boolean
  memWarn: boolean
  adaptiveState: { text: string; warn: boolean }
}>()

function formatAgo(ts: number | null | undefined): string {
  if (!ts) return '尚未调整'
  const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000))
  if (sec < 5) return '刚刚'
  if (sec < 60) return `${sec} 秒前`
  if (sec < 3600) return `${Math.floor(sec / 60)} 分钟前`
  return `${Math.floor(sec / 3600)} 小时前`
}
</script>

<template>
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
</template>

<style scoped>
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

@media (max-width: 760px) {
  .sample-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
</style>
