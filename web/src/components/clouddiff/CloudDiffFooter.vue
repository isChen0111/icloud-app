<script setup lang="ts">
/**
 * 云端对齐检查 · 底部操作条
 *
 * 从 CloudDiffDialog.vue 拆出：展示操作结果/选中摘要与开始对比、全选、删除所选按钮。
 */
import type { CloudDiffGroup } from '../../types'
import { formatBytes } from './cloudDiffHelpers'

defineProps<{
  actionMessage: string
  actionError: string
  active: boolean
  group: CloudDiffGroup
  total: number
  selectedCount: number
  selectedBytes: number
  running: boolean
  starting: boolean
  reportExists: boolean
  integrityOk: boolean
}>()

const emit = defineEmits<{
  'start-compare': []
  'toggle-select-all': []
  'request-confirm': []
}>()
</script>

<template>
  <footer class="cd-foot">
    <div class="cd-actions-msg">
      <span v-if="actionMessage" class="cd-good">{{ actionMessage }}</span>
      <span v-else-if="actionError" class="cd-bad">{{ actionError }}</span>
      <span v-else-if="!active" class="cd-muted">当前不是这个库，请先在设置中心切换过来再对比</span>
      <span v-else-if="group === 'localOnly' && total > 0" class="cd-muted">
        已选 <b>{{ selectedCount }}</b> 项<template v-if="selectedCount > 0">
          · 约 {{ formatBytes(selectedBytes) }}</template
        >
      </span>
    </div>

    <button
      v-if="!running"
      class="ui-btn"
      type="button"
      :disabled="starting || !active"
      @click="emit('start-compare')"
    >
      {{ reportExists ? '重新对比' : '开始对比' }}
    </button>

    <template v-if="group === 'localOnly' && !running">
      <button class="ui-btn" type="button" :disabled="selectedCount === 0" @click="emit('toggle-select-all')">
        {{ selectedCount > 0 && selectedCount === total ? '取消全选' : `全选本组（${total}）` }}
      </button>
      <button
        class="ui-btn ui-btn-danger"
        type="button"
        :disabled="selectedCount === 0 || !integrityOk"
        :title="integrityOk ? '' : '结果不可信时禁止清理，请重新对比'"
        @click="emit('request-confirm')"
      >
        删除所选…
      </button>
    </template>
  </footer>
</template>

<style scoped>
.cd-foot {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  padding: 12px 22px;
  border-top: 1px solid var(--border-card);
  flex-shrink: 0;
}
.cd-actions-msg {
  flex: 1;
  min-width: 120px;
  font-size: 11.5px;
  color: var(--text-2);
}
.cd-actions-msg b {
  color: var(--text-1);
}
.cd-good {
  color: var(--ok);
}
.cd-bad {
  color: var(--danger);
}
.cd-muted {
  color: var(--text-3);
}
@media (max-width: 640px) {
  .cd-foot {
    padding-left: 14px;
    padding-right: 14px;
  }
  .cd-actions-msg {
    flex-basis: 100%;
  }
}
</style>
