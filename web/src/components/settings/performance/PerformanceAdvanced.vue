<script setup lang="ts">
/**
 * 性能与资源 · ⑥ 高级配置（只读 · 环境变量覆盖）
 *
 * 从 PerformanceTab.vue 拆出：折叠面板与只读参数表，含覆盖来源判断。
 */
import { computed, ref } from 'vue'
import type { ResourceSnapshot } from '../../../types'

const props = defineProps<{
  res: ResourceSnapshot
}>()

const advOpen = ref(false)

const TIER_LABEL: Record<string, string> = { low: '低配', medium: '中配', high: '高配' }

const hasOverride = (name: string): boolean =>
  (props.res.overrides ?? []).some((o) => o === name || o.startsWith(`${name}=`))

const advRows = computed(() => {
  const r = props.res
  const presetSource = '预设推导'
  const rows: Array<{ name: string; env: string; value: string; source: string; preset: boolean }> = [
    {
      name: '资源画像档位',
      env: 'RESOURCE_PROFILE',
      value: `${r.tier}（${TIER_LABEL[r.tier] ?? '—'}）`,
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
  <div class="dev-card" :class="{ open: advOpen }">
    <button class="dev-head" type="button" :aria-expanded="advOpen" @click="advOpen = !advOpen">
      <span class="dev-title-wrap">
        <span class="dev-title">高级配置</span>
        <span class="dev-badge">只读 · 环境变量覆盖</span>
      </span>
      <span class="dev-head-right">
        <span>{{ res.overrides.length > 0 ? `${res.overrides.length} 项环境变量覆盖` : '当前无覆盖' }}</span>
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
</template>

<style scoped>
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
</style>
