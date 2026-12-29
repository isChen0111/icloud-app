<script setup lang="ts">
/**
 * 照片库卡片的 icloudpd 运行日志折叠面板
 *
 * 从 LibsTab.vue 拆出：只负责展示与折叠，展开状态由父级统一管理。
 */
defineProps<{
  lines: string[]
  open: boolean
}>()

const emit = defineEmits<{
  toggle: []
}>()
</script>

<template>
  <div class="lib-log">
    <button type="button" class="lib-log-toggle" :aria-expanded="open" @click="emit('toggle')">
      <span>运行日志（{{ lines.length }} 行）</span>
      <svg class="chev" :class="{ open }" viewBox="0 0 12 12" aria-hidden="true">
        <path d="m3 4.5 3 3 3-3" />
      </svg>
    </button>
    <pre v-if="open" class="lib-log-box">{{ lines.join('\n') }}</pre>
  </div>
</template>

<style scoped>
/* 运行日志折叠面板（同步按钮行下方独立整行） */
.lib-log {
  margin: 8px 0 2px;
}
.lib-log-toggle {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  padding: 3px 0;
  border: none;
  border-radius: 4px;
  background: none;
  color: var(--text-2);
  font: inherit;
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
}
.lib-log-toggle:hover {
  color: var(--text-1);
}
.lib-log-toggle:focus-visible {
  outline: 2px solid var(--accent-strong);
  outline-offset: 2px;
}
.lib-log-toggle .chev {
  width: 11px;
  height: 11px;
  margin-left: auto;
  fill: none;
  stroke: currentColor;
  stroke-width: 2;
  stroke-linecap: round;
  stroke-linejoin: round;
  transition: transform 0.15s;
}
.lib-log-toggle .chev.open {
  transform: rotate(180deg);
}
.lib-log-box {
  margin: 6px 0 2px;
  max-height: 240px;
  overflow: auto;
  padding: 8px 10px;
  border: 1px solid var(--border-card);
  border-radius: 8px;
  background: var(--surface-soft);
  color: var(--text-2);
  font:
    11px/1.55 Consolas,
    'Courier New',
    monospace;
  white-space: pre-wrap;
  word-break: break-all;
}
@media (prefers-reduced-motion: reduce) {
  .lib-log-toggle .chev {
    transition: none;
  }
}
</style>
