<script setup lang="ts">
/**
 * 性能与资源 · ② 本机概况
 *
 * 从 PerformanceTab.vue 拆出：硬件画像四张卡与派生参数行。
 */
import { computed } from 'vue'
import type { ResourceSnapshot } from '../../../types'

const props = defineProps<{
  res: ResourceSnapshot
}>()

const TIER_LABEL: Record<string, string> = { low: '低配', medium: '中配', high: '高配' }
const tierLabel = computed(() => TIER_LABEL[props.res.tier] ?? '—')
const memoryGb = computed(() => (props.res.totalMemoryMb / 1024).toFixed(1))
const reservedCores = computed(() => Math.max(0, props.res.cpuCores - props.res.usableCores))
</script>

<template>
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
      <span class="stat-note">{{ res.cpuCores }} 核 / {{ Math.round(res.totalMemoryMb / 1024) }}GB 档位</span>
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
        >{{ res.scan.walkConcurrency }} / {{ res.scan.statConcurrency }} / {{ res.scan.probeConcurrency }}</b
      ></span
    >
  </div>
</template>

<style scoped>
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

@media (max-width: 760px) {
  .overview-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
</style>
