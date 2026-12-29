<script setup lang="ts">
/**
 * 性能与资源 · ③ 实时并发预算
 *
 * 从 PerformanceTab.vue 拆出：共享并发池卡片、总并发占用分段条、三类任务行与调度等待。
 * live 数据由父级统一推导后传入，保证与顶部状态胶囊、自动调节使用同一份口径。
 */
import { computed } from 'vue'
import type { ResourceSnapshot, SchedulerSnapshot } from '../../../types'
import type { LiveBudgetView } from './performanceTypes'

const props = defineProps<{
  live: LiveBudgetView
  scheduler: SchedulerSnapshot | null
  res: ResourceSnapshot | null
}>()

const totalCells = computed(() => {
  const cap = Math.max(props.live.totalCapacity, props.live.runningTotal)
  const cells: Array<'inter' | 'scan' | 'bg' | 'idle'> = []
  for (let i = 0; i < props.live.running.interactive; i++) cells.push('inter')
  for (let i = 0; i < props.live.running.scan; i++) cells.push('scan')
  for (let i = 0; i < props.live.running.thumbnailBackground; i++) cells.push('bg')
  const idle = Math.max(0, cap - props.live.runningTotal)
  for (let i = 0; i < idle; i++) cells.push('idle')
  return cells
})

/** 只有共享池上限小于总预算或降额后有任务待消化时才补充说明；健康且两者相等时第一排已足够 */
const showSharedHint = computed(
  () => props.live.overShared > 0 || props.live.sharedCapacity < props.live.totalCapacity,
)

function formatMs(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return '—'
  if (ms >= 1000) {
    const s = ms / 1000
    return `${Number.isInteger(s) ? s : s.toFixed(1)} s`
  }
  return `${Math.round(ms)} ms`
}
</script>

<template>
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
          <span class="bar-label-main">
            总并发占用（视口缩略图 + 扫描 + 全库缩略图预热）
            <span class="shared-limit-chip">共享池上限 {{ live.sharedCapacity }}</span>
          </span>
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
        <div v-if="showSharedHint" class="shared-caption" :class="{ warn: live.overShared > 0 }">
          <template v-if="live.overShared > 0">
            共享池运行中 <b>{{ live.sharedRunning }}</b> 个，高于当前上限 <b>{{ live.sharedCapacity }}</b>：
            不抢占运行中任务，待其自然结束后按新上限派发。
          </template>
          <template v-else>
            共享池当前上限 <b>{{ live.sharedCapacity }}</b>，低于总并发预算 <b>{{ live.totalCapacity }}</b>：
            差额留给视口缩略图优先使用；扫描与全库缩略图预热共运行 <b>{{ live.sharedRunning }}</b> 个。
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
</template>

<style scoped>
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
  flex-wrap: wrap;
  margin-bottom: 4px;
  color: var(--text-3);
  font-size: 9.5px;
}
.bar-label-main {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
}
.shared-limit-chip {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border: 1px solid var(--pt-border-soft);
  border-radius: 999px;
  background: var(--pt-soft);
  color: var(--text-2);
  font-size: 9px;
  font-weight: 600;
  line-height: 1.4;
  white-space: nowrap;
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

@media (max-width: 760px) {
  .task-rows,
  .wait-strip {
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
}
</style>
