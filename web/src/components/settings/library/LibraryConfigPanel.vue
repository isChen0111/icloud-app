<script setup lang="ts">
/**
 * 照片库卡片的「iCloud 同步设置」折叠区
 *
 * 从 LibsTab.vue 拆出：开关由父级统一控制（同时只展开一个库），草稿与保存状态
 * 留在本组件内，保存成功后通过 saved 事件回写父级库列表。
 */
import { ref, watch } from 'vue'
import { updateLibraryConfig } from '../../../api/client'
import type { LibraryInfo } from '../../../types'

const props = defineProps<{
  lib: LibraryInfo
  open: boolean
}>()

const emit = defineEmits<{
  toggle: []
  saved: [payload: { id: number; untilFound: number; recentLimit: number }]
  error: [message: string]
}>()

type ConfigDraft = { untilFound: number; recentLimit: number; saving: boolean; saved: boolean }
const draft = ref<ConfigDraft | null>(null)

function initDraft(): void {
  draft.value = {
    untilFound: props.lib.untilFound ?? 20,
    recentLimit: props.lib.recentLimit ?? 0,
    saving: false,
    saved: false,
  }
}

watch(
  () => props.open,
  (open) => {
    if (open && !draft.value) initDraft()
  },
  { immediate: true },
)

async function saveConfig(): Promise<void> {
  const d = draft.value
  if (!d || d.saving) return
  const untilFound = Math.max(1, Math.floor(Number(d.untilFound) || 20))
  const recentLimit = Math.max(0, Math.floor(Number(d.recentLimit) || 0))
  d.saving = true
  d.saved = false
  try {
    await updateLibraryConfig(props.lib.id, { untilFound, recentLimit })
    d.saving = false
    d.saved = true
    emit('saved', { id: props.lib.id, untilFound, recentLimit })
    window.setTimeout(() => {
      d.saved = false
    }, 1500)
  } catch (err) {
    d.saving = false
    emit('error', err instanceof Error ? err.message : String(err))
  }
}

/**
 * iCloud 同步设置摘要（折叠状态下也显示）：把两个最常调、也最容易忘的参数摆在明面上。
 * - 连续命中数：只作用于增量同步（--until-found），是「停」的条件而不是数量；
 * - 下载限量：--recent，全量与增量都会追加，0 = 全部。
 */
function configBrief(): string {
  const untilFound = props.lib.untilFound ?? 20
  const recentLimit = props.lib.recentLimit ?? 0
  return `增量：命中 ${untilFound} 个即停 · 下载：${recentLimit > 0 ? `最近 ${recentLimit} 张` : '全部'}`
}

/** 摘要行的完整解释（hover 提示），把「作用范围」也讲清楚 */
function configBriefTitle(): string {
  const untilFound = props.lib.untilFound ?? 20
  const recentLimit = props.lib.recentLimit ?? 0
  const limitText = recentLimit > 0 ? `只处理最近 ${recentLimit} 张` : '全部（不限数量）'
  return `增量同步：往回扫描时连续遇到 ${untilFound} 个本地已存在的文件即停止。下载限量：${limitText}，全量与增量同步都生效。`
}
</script>

<template>
  <button
    class="config-toggle"
    type="button"
    :aria-expanded="open"
    :title="configBriefTitle()"
    @click="emit('toggle')"
  >
    <span class="config-toggle-label">iCloud 同步设置</span>
    <svg class="chev" :class="{ open }" viewBox="0 0 12 12" aria-hidden="true">
      <path d="m3 4.5 3 3 3-3" />
    </svg>
    <span class="config-brief">{{ configBrief() }}</span>
  </button>
  <div v-if="open && draft" class="lib-config">
    <section class="config-section">
      <span class="config-section-title">同步参数</span>
      <div class="config-edit-row">
        <div class="config-edit-field">
          <label class="config-edit-label" :for="`uf-${lib.id}`">增量 · 连续命中数</label>
          <input
            :id="`uf-${lib.id}`"
            v-model.number="draft.untilFound"
            type="number"
            min="1"
            max="999"
            class="config-input"
          />
          <p class="config-hint">往回扫描时连续 N 个本地已存在就停。默认 20。</p>
        </div>
        <div class="config-edit-field">
          <label class="config-edit-label" :for="`rl-${lib.id}`">下载限量</label>
          <input
            :id="`rl-${lib.id}`"
            v-model.number="draft.recentLimit"
            type="number"
            min="0"
            max="99999"
            class="config-input"
          />
          <p class="config-hint">只处理最近 N 张。填 0 = 全量不限（推荐）。</p>
        </div>
        <div class="config-edit-actions">
          <button class="ui-btn ui-btn-primary" type="button" :disabled="draft.saving" @click="saveConfig">
            {{ draft.saving ? '保存中…' : draft.saved ? '已保存 ✓' : '保存' }}
          </button>
        </div>
      </div>

      <div class="config-readonly">
        <div class="config-row">
          <span class="config-key">命令模式</span><code>download（只下载，不删除云端照片）</code>
        </div>
        <div class="config-row">
          <span class="config-key">区域</span><code>--domain cn（中国大陆区）</code>
        </div>
        <div class="config-row">
          <span class="config-key">目录结构</span><code>%Y/%m/%d（固定不可更改，代码按此读取）</code>
        </div>
        <div class="config-row">
          <span class="config-key">EXIF</span
          ><code>不传 --set-exif-datetime（保持云端原片字节不变，缺日期由目录/mtime 兜底）</code>
        </div>
        <div class="config-row">
          <span class="config-key">会话</span
          ><code>cookie 存于各库 cookies 目录，过期后在主界面/本页重新链接</code>
        </div>
      </div>
    </section>
  </div>
</template>

<style scoped>
/* iCloud 同步设置展开区 */
.config-toggle {
  display: flex;
  align-items: center;
  gap: 5px;
  width: 100%;
  margin-top: 9px;
  padding: 3px 2px;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--accent-ink);
  font: inherit;
  font-size: 11.5px;
  font-weight: 600;
  text-align: left;
  cursor: pointer;
}
.config-toggle:hover {
  color: var(--accent-strong);
}
.config-toggle:focus-visible {
  outline: 2px solid var(--accent-strong);
  outline-offset: 2px;
}
.config-toggle-label {
  flex-shrink: 0;
}
/* 参数摘要：跟在折叠箭头之后，灰字细体，靠颜色与字重区分层级；
   不做 flex:1 / 右对齐——那样会被中间留白拉成互不相干的左右两块。
   窄屏时先压缩这一段（ellipsis），保证标题与箭头始终可见 */
.config-brief {
  min-width: 0;
  margin-left: 4px;
  overflow: hidden;
  color: var(--text-3);
  font-size: 11px;
  font-weight: 400;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.config-toggle .chev {
  flex-shrink: 0;
  width: 11px;
  height: 11px;
  fill: none;
  stroke: currentColor;
  stroke-width: 2;
  stroke-linecap: round;
  stroke-linejoin: round;
  transition: transform 0.15s;
}
.config-toggle .chev.open {
  transform: rotate(180deg);
}
.lib-config {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin-top: 8px;
}
/* 展开区内的两块同级设置卡片：统一样式，不嵌套、不互相包含 */
.config-section {
  padding: 12px 14px;
  border: 1px solid var(--border-card);
  border-radius: 10px;
  background: var(--bg-panel);
}
.config-section-title {
  display: block;
  margin-bottom: 9px;
  color: var(--text-2);
  font-size: 11px;
  font-weight: 650;
}
/* 可编辑区 */
.config-edit-row {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  gap: 14px;
  padding-bottom: 10px;
  margin-bottom: 8px;
  border-bottom: 1px solid var(--border-soft);
}
.config-edit-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 140px;
}
.config-edit-label {
  font-size: 11px;
  color: var(--text-2);
  font-weight: 600;
  line-height: 1.4;
}
.config-input {
  width: 110px;
  height: 28px;
  padding: 0 9px;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: var(--bg-panel);
  color: var(--text-1);
  font: inherit;
  font-size: 12px;
  box-sizing: border-box;
}
.config-input:focus {
  outline: none;
  border-color: var(--accent-strong);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent-strong) 15%, transparent);
}
.config-hint {
  margin: 0;
  font-size: 10.5px;
  color: var(--text-3);
  line-height: 1.4;
  max-width: 220px;
  min-height: 2.8em;
}
.config-edit-actions {
  align-self: flex-end;
  padding-bottom: 1px;
}
/* 只读参数区 */
.config-readonly {
  padding-bottom: 0;
}

/* 只读参数行（仍在「同步参数」卡片里） */
.config-row {
  display: flex;
  gap: 12px;
  padding: 5px 0;
  border-bottom: 1px solid var(--border-soft);
  font-size: 11.5px;
}
.config-row:last-child {
  border-bottom: none;
}
.config-key {
  flex: 0 0 90px;
  color: var(--text-2);
  font-weight: 600;
}
.config-row code {
  font-family: ui-monospace, Consolas, monospace;
  font-size: 11px;
  color: var(--text-2);
  word-break: break-all;
}

@media (prefers-reduced-motion: reduce) {
  .config-toggle .chev {
    transition: none;
  }
}
@media (max-width: 640px) {
  .config-edit-row {
    gap: 10px;
  }
  .config-edit-field {
    flex: 1 1 100%;
    min-width: 0;
  }
  .config-input,
  .config-hint {
    width: 100%;
    max-width: none;
  }
  .config-hint {
    min-height: 0;
  }
  .config-edit-actions {
    width: 100%;
  }
  .config-edit-actions .ui-btn {
    width: 100%;
  }
}
</style>
