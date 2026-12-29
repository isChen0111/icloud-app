<script setup lang="ts">
/**
 * 视频迁移 · 右侧「待迁移」与主操作区
 *
 * 从 VideoMigrateDialog.vue 拆出：展示已选项、预检汇总、问题明细与主按钮。
 * 选择集、预检/执行状态机与请求调用仍由父级持有，本组件只发意图事件。
 */
import { formatBytes } from '../../utils/format'
import type { MigrateCandidate, MigrateVerdict } from '../../types'
import { verdictLabel } from './migrateLabels'

defineProps<{
  selectedItems: MigrateCandidate[]
  selectedCount: number
  max: number
  selectedBytes: number
  okIdsCount: number
  unknownIdsCount: number
  okBytes: number
  badItems: MigrateCandidate[]
  hasTargetConflict: boolean
  verdicts: Map<number, { kind: MigrateVerdict; detail?: string }>
  error: string
  phase: 'select' | 'checking' | 'running' | 'done'
  elapsed: number
  primaryAction: 'apply' | 'precheck' | 'none'
  lastRun: { checked: number; cached: number } | null
  locked: boolean
}>()

const emit = defineEmits<{
  remove: [id: number]
  stop: []
  precheck: []
  apply: []
}>()
</script>

<template>
  <aside class="mv-cart">
    <div class="mv-cart-head">待迁移 {{ selectedCount }} / {{ max }}</div>
    <div class="mv-cart-body">
      <p v-if="selectedItems.length === 0" class="mv-cart-empty">在左侧勾选视频，会出现在这里。</p>
      <template v-else>
        <div v-for="c in selectedItems" :key="c.id" class="mv-cart-item">
          <span class="name" :title="c.filename">{{ c.filename }}</span>
          <span class="size">{{ formatBytes(c.size) }}</span>
          <button class="x" type="button" aria-label="移除" :disabled="locked" @click="emit('remove', c.id)">
            ×
          </button>
        </div>
      </template>
    </div>

    <div class="mv-cart-foot">
      <div class="mv-sum">
        <span>合计</span>
        <span>{{ formatBytes(selectedBytes) }}</span>
      </div>

      <!-- 汇总只反映「当前选中 ∩ 已有结论」：取消勾选立刻跟着变，不会残留上一次的数字 -->
      <p v-if="okIdsCount > 0" class="mv-verdict ok">
        {{ okIdsCount }} 项可以迁移，合计 {{ formatBytes(okBytes) }}
      </p>
      <p v-if="unknownIdsCount > 0" class="mv-verdict">另有 {{ unknownIdsCount }} 项还没核对云端</p>
      <details v-if="badItems.length > 0" class="mv-issues">
        <summary>需处理 {{ badItems.length }} 项</summary>
        <div class="mv-issues-body">
          <div v-for="c in badItems" :key="c.id">
            <strong>{{ c.filename }}</strong>
            <span>
              {{ verdictLabel(verdicts.get(c.id)?.kind ?? 'local-changed')
              }}<template v-if="verdicts.get(c.id)?.detail"> —— {{ verdicts.get(c.id)?.detail }}</template>
            </span>
          </div>
          <p v-if="hasTargetConflict" class="mv-issues-tip">
            目标已存在的项：确认两份是同一份后，<b>删掉本地导入目录那份、再重新预检</b>即可正常迁移；不删就保持两份。应用不会代你删。
          </p>
        </div>
      </details>

      <p v-if="error" class="mv-error">{{ error }}</p>

      <button v-if="phase === 'running'" class="ui-btn block" type="button" @click="emit('stop')">
        停止（当前项处理完生效）
      </button>
      <button v-else-if="phase === 'checking'" class="ui-btn ui-btn-primary block" type="button" disabled>
        正在核对云端… {{ elapsed }}s
      </button>
      <!-- 全部核对通过：直接给「开始迁移」，不必再点一次预检 -->
      <button
        v-else-if="primaryAction === 'apply'"
        class="ui-btn ui-btn-primary block"
        type="button"
        @click="emit('apply')"
      >
        开始迁移（{{ okIdsCount }} 项）
      </button>
      <!-- 还有没核对的项：主按钮只核对新增的那些，已对过的绝不重跑 -->
      <template v-else-if="primaryAction === 'precheck'">
        <button class="ui-btn ui-btn-primary block" type="button" @click="emit('precheck')">
          预检{{ unknownIdsCount === selectedCount ? '' : `新增的 ${unknownIdsCount} 项` }}
        </button>
        <button v-if="okIdsCount > 0" class="ui-btn block separate" type="button" @click="emit('apply')">
          只迁移已核对的 {{ okIdsCount }} 项
        </button>
      </template>
      <button v-else class="ui-btn ui-btn-primary block" type="button" disabled>预检</button>

      <p v-if="phase === 'checking'" class="mv-note">
        启动 iCloud 会话固定要 10 秒左右（与勾选条数无关），之后才逐条核对。
      </p>
      <p v-else-if="lastRun && lastRun.cached > 0" class="mv-note">
        本次核对了 {{ lastRun.checked }} 项，{{ lastRun.cached }} 项沿用已有结论（1 小时内有效）。
      </p>
      <p v-else class="mv-note">预检只读；已核对过的项不会重复核对，取消勾选也不会丢结论。</p>
    </div>
  </aside>
</template>

<style scoped>
.mv-cart {
  display: flex;
  flex-direction: column;
  min-height: 0;
  border-top: 1px solid var(--border-card);
  border-left: 1px solid var(--border-card);
  background: var(--surface-card);
}
.mv-cart-head {
  padding: 8px 14px;
  border-bottom: 1px solid var(--border-card);
  background: var(--surface-soft);
  font-size: 11px;
  font-weight: 600;
  color: var(--text-2);
}
.mv-cart-body {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  padding: 6px 0;
}
.mv-cart-empty {
  padding: 150px 16px 0;
  text-align: center;
  font-size: 11.5px;
  line-height: 1.7;
  color: var(--text-3);
}
.mv-cart-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 5px 14px;
  font-size: 11px;
}
.mv-cart-item .name {
  flex: 1 1 auto;
  min-width: 0;
  color: var(--text-1);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.mv-cart-item .size {
  color: var(--text-3);
  font-variant-numeric: tabular-nums;
}
.mv-cart-item .x {
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--text-3);
  cursor: pointer;
  font-size: 13px;
  line-height: 1;
  padding: 2px 4px;
}
.mv-cart-item .x:hover:not(:disabled) {
  color: var(--danger);
  background: color-mix(in srgb, var(--danger) 8%, transparent);
}
.mv-cart-item .x:focus-visible {
  outline: 2px solid var(--accent-strong);
  outline-offset: 1px;
}
.mv-cart-item .x:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.mv-cart-foot {
  border-top: 1px solid var(--border-card);
  padding: 10px 14px 14px;
}
.mv-sum {
  display: flex;
  justify-content: space-between;
  font-size: 11.5px;
  color: var(--text-2);
  margin-bottom: 8px;
}
.mv-verdict {
  margin: 0 0 8px;
  font-size: 11px;
  color: var(--text-2);
  line-height: 1.55;
}
.mv-verdict.ok {
  color: var(--ok);
}
.mv-issues {
  margin: 0 0 8px;
  font-size: 10.5px;
  color: var(--text-2);
}
.mv-issues summary {
  cursor: pointer;
}
.mv-issues summary:focus-visible {
  outline: 2px solid var(--accent-strong);
  outline-offset: 2px;
  border-radius: 4px;
}
.mv-issues-body {
  margin-top: 6px;
  max-height: 118px;
  overflow: auto;
}
.mv-issues-body div {
  padding: 3px 0;
  line-height: 1.55;
}
.mv-issues-body strong {
  font-weight: 600;
  color: var(--text-1);
  margin-right: 4px;
}
/* 处置指引：只出现一次，跟在明细后面，不跟着每一条重复 */
.mv-issues-tip {
  margin: 6px 0 0;
  padding-top: 6px;
  border-top: 1px dashed var(--border-card);
  font-size: 10px;
  line-height: 1.6;
  color: var(--text-2);
}
.mv-issues-tip b {
  font-weight: 600;
  color: var(--text-1);
}
.mv-error {
  margin: 0 0 8px;
  font-size: 11px;
  color: var(--danger);
  line-height: 1.5;
}
.mv-note {
  margin: 8px 0 0;
  font-size: 10.5px;
  color: var(--text-3);
  line-height: 1.55;
}

/* 按钮基础样式由全局 .ui-btn / .ui-btn-primary / .ui-btn-ghost 提供 */
.block {
  width: 100%;
}
/* 主按钮下方并列的次要动作（只迁移已核对项）：拉开一点，避免被当成同一件事 */
.separate {
  margin-top: 6px;
  color: var(--text-3);
  box-shadow: none;
}

@media (max-width: 700px) {
  .mv-cart {
    border-left: 0;
    border-top: 1px solid var(--border-card);
  }
  .mv-cart-empty {
    padding: 28px 16px;
  }
}
</style>
