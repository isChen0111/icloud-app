<script setup lang="ts">
/**
 * 视频迁移 · 结果页
 *
 * 从 VideoMigrateDialog.vue 拆出：展示本批迁移结果、失败明细、补搬入口与后续动作。
 */
defineProps<{
  lastBatch: {
    moved: number
    failed: { id: number; filename: string; reason: string }[]
    cloudOnly: number
  } | null
  cancelled: boolean
  error: string
  running: boolean
}>()

const emit = defineEmits<{
  'move-fixups': []
  close: []
  'next-batch': []
}>()
</script>

<template>
  <div class="mv-result">
    <div class="mv-result-big">
      已迁移 <em>{{ lastBatch?.moved ?? 0 }}</em> 个<template v-if="cancelled">（已停止）</template>
    </div>
    <div class="mv-tally">
      <span
        >成功 <b>{{ lastBatch?.moved ?? 0 }}</b></span
      >
      <span
        >失败 <b>{{ lastBatch?.failed.length ?? 0 }}</b></span
      >
      <span v-if="(lastBatch?.cloudOnly ?? 0) > 0" class="danger">
        云端已删未搬成 <b>{{ lastBatch?.cloudOnly }}</b>
        <button class="mv-link" type="button" :disabled="running" @click="emit('move-fixups')">
          立即补搬（不动云端）
        </button>
      </span>
    </div>
    <p v-if="error" class="mv-error">{{ error }}</p>
    <ul v-if="lastBatch?.failed.length" class="mv-fails">
      <li v-for="f in lastBatch.failed" :key="f.id">
        <strong>{{ f.filename }}</strong><span>{{ f.reason }}</span>
      </li>
    </ul>
    <p class="mv-hint">提示：去 iCloud 清空「最近删除」，空间才会释放。</p>
    <div class="mv-result-actions">
      <button class="ui-btn" type="button" @click="emit('close')">关闭</button>
      <button class="ui-btn ui-btn-primary" type="button" @click="emit('next-batch')">继续下一批</button>
    </div>
  </div>
</template>

<style scoped>
.mv-error {
  margin: 0 0 8px;
  font-size: 11px;
  color: var(--danger);
  line-height: 1.5;
}
/* 结果页里「立即补搬」这类内联动作：看起来像链接，但语义是按钮 */
.mv-link {
  margin-left: 6px;
  padding: 0;
  border: 0;
  border-radius: 4px;
  background: none;
  color: inherit;
  font: inherit;
  font-weight: 600;
  text-decoration: underline;
  cursor: pointer;
}
.mv-link:hover:not(:disabled) {
  opacity: 0.75;
}
.mv-link:focus-visible {
  outline: 2px solid var(--accent-strong);
  outline-offset: 2px;
}
.mv-link:disabled {
  cursor: not-allowed;
  opacity: 0.5;
}

/* 结果 */
.mv-result {
  padding: 26px 24px;
}
.mv-result-big {
  font-size: 18px;
  font-weight: 700;
  color: var(--text-1);
}
.mv-result-big em {
  font-style: normal;
  color: var(--accent-ink);
  font-variant-numeric: tabular-nums;
}
.mv-tally {
  display: flex;
  flex-wrap: wrap;
  gap: 10px 18px;
  margin-top: 12px;
  font-size: 12px;
  color: var(--text-2);
}
.mv-tally b {
  color: var(--text-1);
  font-variant-numeric: tabular-nums;
}
.mv-tally .danger {
  color: var(--danger);
}
.mv-tally .danger b {
  color: var(--danger);
}
.mv-fails {
  margin: 14px 0 0;
  padding: 0;
  list-style: none;
  max-height: 150px;
  overflow: auto;
}
.mv-fails li {
  display: flex;
  gap: 8px;
  padding: 3px 0;
  font-size: 11px;
  color: var(--text-3);
}
.mv-fails strong {
  font-weight: 600;
  color: var(--text-2);
}
.mv-hint {
  margin: 16px 0 0;
  padding: 10px 12px;
  border: 1px solid var(--warn-line);
  border-radius: 8px;
  background: var(--warn-soft);
  color: var(--warn);
  font-size: 11.5px;
  line-height: 1.6;
}
.mv-result-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 18px;
}
@media (max-width: 700px) {
  .mv-result {
    padding: 20px 16px;
  }
}
</style>
