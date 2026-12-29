<script setup lang="ts">
/**
 * 云端对齐检查 · 不可信原因 + 摘要卡片 + 分组 tab
 *
 * 从 CloudDiffDialog.vue 拆出：展示报告摘要并发出切换分组事件。
 */
import type { CloudDiffGroup, CloudDiffSummary } from '../../types'

defineProps<{
  counts: CloudDiffSummary['counts'] | null
  integrity: CloudDiffSummary['integrity'] | null
  group: CloudDiffGroup
}>()

const emit = defineEmits<{
  'switch-group': [next: CloudDiffGroup]
}>()
</script>

<template>
  <!-- 不可信原因（逐条，不折叠：这正是用户需要判断的信息） -->
  <div v-if="integrity && !integrity.ok" class="cd-integrity">
    <p>本次清单没有通过完整性检查，结果仅供参考：</p>
    <ul>
      <li v-for="reason in integrity.reasons" :key="reason">{{ reason }}</li>
    </ul>
  </div>

  <!-- 摘要 -->
  <div class="cd-summary">
    <div class="cd-cell">
      <span class="k">两侧一致</span>
      <span class="v">{{ counts?.matched ?? '—' }}</span>
      <span class="n">已配对，不处理</span>
    </div>
    <button
      class="cd-cell click cloud"
      :class="{ on: group === 'cloudOnly' }"
      type="button"
      @click="emit('switch-group', 'cloudOnly')"
    >
      <span class="k">云端独有</span>
      <span class="v">{{ counts?.cloudOnly ?? '—' }}</span>
      <span class="n">本地没有，仅展示</span>
    </button>
    <button
      class="cd-cell click local"
      :class="{ on: group === 'localOnly' }"
      type="button"
      @click="emit('switch-group', 'localOnly')"
    >
      <span class="k">本地独有</span>
      <span class="v">{{ counts?.localOnly ?? '—' }}</span>
      <span class="n">云端已删除，可清理</span>
    </button>
    <button
      class="cd-cell click review"
      :class="{ on: group === 'review' }"
      type="button"
      @click="emit('switch-group', 'review')"
    >
      <span class="k">待人工确认</span>
      <span class="v">{{ counts?.review ?? '—' }}</span>
      <span class="n">目录漂移 / 同名多份 / 实况缺件</span>
    </button>
  </div>

  <!-- 分组 tab -->
  <div class="cd-tabs">
    <button
      type="button"
      class="cd-tab"
      :class="{ on: group === 'cloudOnly' }"
      @click="emit('switch-group', 'cloudOnly')"
    >
      云端独有<span class="count">{{ counts?.cloudOnly ?? 0 }}</span>
    </button>
    <button
      type="button"
      class="cd-tab"
      :class="{ on: group === 'localOnly' }"
      @click="emit('switch-group', 'localOnly')"
    >
      本地独有<span class="count">{{ counts?.localOnly ?? 0 }}</span>
    </button>
    <button
      type="button"
      class="cd-tab"
      :class="{ on: group === 'review' }"
      @click="emit('switch-group', 'review')"
    >
      待人工确认<span class="count">{{ counts?.review ?? 0 }}</span>
    </button>
  </div>
</template>

<style scoped>
.cd-integrity {
  margin: 12px 22px 0;
  padding: 10px 12px;
  border: 1px solid var(--warn-line);
  border-radius: 8px;
  background: var(--warn-soft);
  color: var(--warn);
  font-size: 12px;
  line-height: 1.55;
}
.cd-integrity p {
  margin: 0 0 4px;
  font-weight: 600;
}
.cd-integrity ul {
  margin: 0;
  padding-left: 18px;
}

.cd-summary {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 10px;
  padding: 14px 22px;
  flex-shrink: 0;
}
.cd-cell {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 10px 12px;
  border: 1px solid var(--border-card);
  border-radius: 10px;
  background: var(--surface-card);
  text-align: left;
  font: inherit;
  color: inherit;
}
.cd-cell.click {
  cursor: pointer;
  transition:
    border-color 0.15s ease,
    background 0.15s ease;
}
.cd-cell.click:hover {
  border-color: color-mix(in srgb, var(--accent-strong) 35%, var(--border-card));
  background: var(--surface-card-hover);
}
.cd-cell.click:focus-visible {
  outline: 2px solid var(--accent-strong);
  outline-offset: 2px;
}
.cd-cell.on {
  border-color: var(--accent-line);
  background: var(--accent-soft);
}
.cd-cell .k {
  font-size: 11px;
  color: var(--text-2);
}
.cd-cell .v {
  font-size: 22px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.cd-cell .n {
  font-size: 11px;
  color: var(--text-3);
}
.cd-cell.cloud .v {
  color: var(--accent-ink);
}
.cd-cell.local .v {
  color: var(--danger);
}
.cd-cell.review .v {
  color: var(--warn);
}

.cd-tabs {
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 0 22px;
  border-bottom: 1px solid var(--border-card);
  flex-shrink: 0;
}
.cd-tab {
  border: none;
  background: none;
  font: inherit;
  font-size: 12px;
  color: var(--text-2);
  padding: 9px 10px;
  border-bottom: 2px solid transparent;
  cursor: pointer;
}
.cd-tab:hover {
  color: var(--text-1);
}
.cd-tab:focus-visible {
  outline: 2px solid var(--accent-strong);
  outline-offset: -2px;
  border-radius: 4px;
}
.cd-tab.on {
  color: var(--text-1);
  font-weight: 600;
  border-bottom-color: var(--accent);
}
.cd-tab .count {
  display: inline-block;
  min-width: 18px;
  padding: 0 5px;
  margin-left: 5px;
  border-radius: 9px;
  background: var(--bg-field);
  font-size: 11px;
  font-weight: 500;
  color: var(--text-2);
  font-variant-numeric: tabular-nums;
}
.cd-tab.on .count {
  background: var(--accent-soft);
  color: var(--accent-ink);
}

@media (max-width: 860px) {
  .cd-summary {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
@media (max-width: 640px) {
  .cd-summary,
  .cd-tabs {
    padding-left: 14px;
    padding-right: 14px;
  }
  .cd-cell .v {
    font-size: 19px;
  }
}
@media (prefers-reduced-motion: reduce) {
  .cd-cell.click {
    transition: none;
  }
}
</style>
