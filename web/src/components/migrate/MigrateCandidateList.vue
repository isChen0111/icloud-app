<script setup lang="ts">
/**
 * 视频迁移 · 左侧候选列表
 *
 * 从 VideoMigrateDialog.vue 拆出：只渲染当前筛选下的候选视频与勾选状态，
 * 选择集与单批上限判断仍由父级统一持有。
 */
import { thumbUrl } from '../../api/client'
import { formatBytes, formatDuration } from '../../utils/format'
import type { MigrateCandidate, MigrateVerdict } from '../../types'
import { dateOf, verdictLabel } from './migrateLabels'

const props = defineProps<{
  candidates: MigrateCandidate[]
  selected: number[]
  loading: boolean
  total: number
  totalBytes: number
  disabled: boolean
  canSelectMore: boolean
  verdicts: Map<number, { kind: MigrateVerdict; detail?: string }>
}>()

const emit = defineEmits<{
  toggle: [id: number]
  preview: [id: number]
}>()

function isSelected(id: number): boolean {
  return props.selected.includes(id)
}

function isBlocked(id: number): boolean {
  return props.disabled || (!props.canSelectMore && !isSelected(id))
}
</script>

<template>
  <div class="mv-list">
    <div class="mv-thead">
      <span class="c-chk"><input type="checkbox" :checked="false" disabled /></span>
      <span class="c-thumb"></span>
      <span class="c-name">文件</span>
      <span class="c-size">大小</span>
    </div>
    <div class="mv-rows">
      <p v-if="loading" class="mv-empty">正在读取 iCloud 视频…</p>
      <p v-else-if="candidates.length === 0" class="mv-empty">这个筛选下没有可迁移的视频。</p>
      <template v-else>
        <div
          v-for="c in candidates"
          :key="c.id"
          class="mv-row"
          :class="{ on: isSelected(c.id), dim: !canSelectMore && !isSelected(c.id) }"
          role="checkbox"
          :aria-checked="isSelected(c.id)"
          :tabindex="disabled ? -1 : 0"
          @click="emit('toggle', c.id)"
          @keydown.space.prevent="emit('toggle', c.id)"
          @keydown.enter.prevent="emit('toggle', c.id)"
        >
          <span class="c-chk">
            <input
              type="checkbox"
              :checked="isSelected(c.id)"
              :disabled="isBlocked(c.id)"
              tabindex="-1"
              @click.stop="emit('toggle', c.id)"
            />
          </span>
          <span class="c-thumb">
            <img :src="thumbUrl(c.id, 'grid')" alt="" loading="lazy" />
            <button
              class="c-play"
              type="button"
              :aria-label="`预览 ${c.filename}`"
              title="预览（播放本机 icloud/ 里的那份原片）"
              @click.stop="emit('preview', c.id)"
            >
              ▶
            </button>
          </span>
          <span class="c-name">
            <span class="n">
              {{ c.filename }}
              <i v-if="c.fixup" class="n-fixup" title="云端原片已删除，只需把本地这份搬进本地导入目录"
                >待补搬</i
              >
            </span>
            <span class="m">{{ dateOf(c.dateTaken) }} · {{ formatDuration(c.duration) }}</span>
          </span>
          <span class="c-size">{{ formatBytes(c.size) }}</span>
          <span v-if="verdicts.get(c.id)" class="c-badge" :class="verdicts.get(c.id)?.kind">
            {{ verdictLabel(verdicts.get(c.id)?.kind ?? 'local-changed') }}
          </span>
        </div>
      </template>
    </div>
    <p v-if="total > candidates.length" class="mv-foot">
      共 {{ total }} 个 iCloud 视频（{{ formatBytes(totalBytes) }}），这里显示容量最大的
      {{ candidates.length }} 个
    </p>
  </div>
</template>

<style scoped>
.mv-list {
  display: flex;
  flex-direction: column;
  min-height: 0;
  border-top: 1px solid var(--border-card);
}
.mv-thead {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 7px 18px;
  border-bottom: 1px solid var(--border-card);
  background: var(--surface-soft);
  font-size: 10.5px;
  font-weight: 600;
  color: var(--text-3);
}
.mv-thead .c-chk,
.mv-row .c-chk {
  width: 14px;
  flex: 0 0 14px;
}
.mv-thead .c-thumb,
.mv-row .c-thumb {
  width: 36px;
  flex: 0 0 36px;
}
.mv-thead .c-name {
  flex: 1 1 auto;
}
.mv-thead .c-size {
  width: 80px;
  text-align: right;
}
.mv-rows {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  overscroll-behavior: contain;
}
.mv-empty {
  padding: 44px 18px;
  text-align: center;
  font-size: 11.5px;
  color: var(--text-3);
}

.mv-row {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  padding: 8px 18px;
  border: 0;
  border-bottom: 1px solid var(--border-soft);
  background: transparent;
  text-align: left;
  cursor: pointer;
  transition: background 0.15s ease;
}
.mv-row:hover {
  background: var(--surface-soft);
}
.mv-row:focus-visible {
  outline: 2px solid var(--accent-strong);
  outline-offset: -2px;
}
.mv-row.on {
  background: var(--accent-soft);
}
.mv-row.dim {
  opacity: 0.6;
}
.mv-row .c-thumb {
  position: relative;
  width: 36px;
  height: 36px;
  flex: 0 0 36px;
}
.mv-row .c-thumb img {
  width: 36px;
  height: 36px;
  border-radius: 6px;
  object-fit: cover;
  background: var(--bg-field);
  display: block;
}
/* 预览键：平时半透明，hover 行时变实——既提示可点，又不把列表变成一片按钮 */
.c-play {
  position: absolute;
  inset: 0;
  display: grid;
  place-items: center;
  border: 0;
  border-radius: 6px;
  background: rgb(0 0 0 / 28%);
  color: color-mix(in srgb, var(--bg-panel) 88%, transparent);
  font-size: 11px;
  line-height: 1;
  cursor: pointer;
  opacity: 0;
  transition:
    opacity 0.15s ease,
    background 0.15s ease;
  padding-left: 2px;
}
.mv-row:hover .c-play,
.c-play:focus-visible {
  opacity: 1;
}
.c-play:hover {
  background: rgb(0 0 0 / 48%);
  color: var(--bg-panel);
}
.c-play:focus-visible {
  outline: 2px solid var(--bg-panel);
  outline-offset: -2px;
}
.mv-row .c-name {
  display: flex;
  flex-direction: column;
  justify-content: center;
  flex: 1 1 auto;
  min-width: 0;
}
.mv-row .n {
  display: block;
  font-size: 12px;
  color: var(--text-1);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.mv-row .m {
  display: block;
  margin-top: 2px;
  font-size: 10.5px;
  color: var(--text-3);
}
/* 「待补搬」标签：文件名后跟一个小胶囊，说明这条不再动云端（见后端 MigrateCandidate.fixup） */
.mv-row .n-fixup {
  margin-left: 6px;
  padding: 1px 6px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--danger) 10%, transparent);
  color: var(--danger);
  font-size: 9.5px;
  font-style: normal;
  vertical-align: 1px;
}
.mv-row .c-size {
  width: 80px;
  text-align: right;
  font-size: 11.5px;
  color: var(--text-2);
  font-variant-numeric: tabular-nums;
}
.c-badge {
  flex: 0 0 auto;
  padding: 1px 7px;
  border-radius: 999px;
  font-size: 10px;
  color: var(--text-3);
  background: var(--bg-meta);
}
.c-badge.ok {
  color: var(--ok);
  background: var(--ok-soft);
}
.c-badge.cloud-missing,
.c-badge.cloud-ambiguous,
.c-badge.cloud-size-mismatch,
.c-badge.target-exists-same,
.c-badge.target-exists-diff,
.c-badge.local-changed {
  color: var(--warn);
  background: var(--warn-soft);
}
.mv-foot {
  margin: 0;
  padding: 8px 18px;
  border-top: 1px solid var(--border-card);
  font-size: 10.5px;
  color: var(--text-3);
}
@media (max-width: 700px) {
  .mv-thead,
  .mv-row,
  .mv-foot {
    padding-left: 14px;
    padding-right: 14px;
  }
}
@media (prefers-reduced-motion: reduce) {
  .mv-row {
    transition: none;
  }
}
</style>
