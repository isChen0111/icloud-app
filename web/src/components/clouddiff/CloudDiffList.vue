<script setup lang="ts">
/**
 * 云端对齐检查 · 分组列表
 *
 * 从 CloudDiffDialog.vue 拆出：按当前分组渲染三组列表、勾选框与加载更多。
 * 选中集、分页加载与业务动作仍由父级持有。
 */
import { computed } from 'vue'
import { thumbUrl } from '../../api/client'
import type { CloudDiffGroup, CloudOnlyItem, LocalOnlyItem, ReviewItem } from '../../types'
import { formatBytes, isLocalOnly, isReview, reasonLabel, type DiffItem } from './cloudDiffHelpers'

const props = defineProps<{
  reportExists: boolean
  active: boolean
  group: CloudDiffGroup
  items: DiffItem[]
  selected: Set<number>
  selectedCount: number
  total: number
  loadingItems: boolean
  itemError: string
}>()

const emit = defineEmits<{
  'toggle-select-all': []
  toggle: [item: LocalOnlyItem]
  'focus-review': [item: ReviewItem]
  'view-in-wall': [id: number | null]
  'load-more': []
}>()

const cloudRows = computed<CloudOnlyItem[]>(() =>
  props.group === 'cloudOnly' ? (props.items as CloudOnlyItem[]) : [],
)
const localRows = computed<LocalOnlyItem[]>(() =>
  props.group === 'localOnly' ? (props.items as LocalOnlyItem[]) : [],
)
const reviewRows = computed<ReviewItem[]>(() =>
  props.group === 'review' ? (props.items as ReviewItem[]) : [],
)

function onScroll(e: Event): void {
  const el = e.target as HTMLElement
  // 距底 160px 内自动续载（分页 100 条，滚动体验接近连续）
  if (el.scrollTop + el.clientHeight >= el.scrollHeight - 160) emit('load-more')
}
</script>

<template>
  <div class="cd-list">
    <div class="cd-list-head">
      <span
        v-if="group === 'localOnly'"
        class="cd-check"
        :class="{ on: selectedCount > 0 && selectedCount === total }"
        @click="emit('toggle-select-all')"
      />
      <span v-else class="cd-check ghost" />
      <span>{{
        group === 'cloudOnly' ? '云端路径' : group === 'localOnly' ? '文件名 / 相对路径' : '文件 / 原因'
      }}</span>
      <span class="cd-list-meta">{{
        group === 'cloudOnly' ? '类型 · 日期' : group === 'localOnly' ? '拍摄时间 · 大小' : '说明'
      }}</span>
    </div>

    <div class="cd-scroll" @scroll="onScroll">
      <div v-if="!reportExists" class="cd-empty">
        还没有结果。{{ active ? '点右上角「开始对比」' : '请先切换到该照片库' }}
      </div>
      <div v-else-if="items.length === 0 && !loadingItems" class="cd-empty">
        {{
          group === 'cloudOnly'
            ? '没有云端独有的项'
            : group === 'localOnly'
              ? '没有可清理的本地副本'
              : '没有需要人工确认的项'
        }}
      </div>

      <!-- 云端独有：只读 -->
      <template v-if="group === 'cloudOnly'">
        <div v-for="item in cloudRows" :key="item.path" class="cd-row">
          <span class="cd-check ghost" />
          <div class="cd-thumb cloud" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="20" height="20" fill="none">
              <path
                d="M7 18h10a4 4 0 0 0 .6-7.96A6 6 0 0 0 6.1 9.4 4.3 4.3 0 0 0 7 18Z"
                stroke="currentColor"
                stroke-width="1.5"
                stroke-linejoin="round"
              />
            </svg>
          </div>
          <div class="cd-meta">
            <div class="cd-name">{{ item.filename }}</div>
            <div class="cd-path">{{ item.displayPath ?? item.path }}</div>
          </div>
          <span class="cd-tag">{{ item.kind === 'video' ? '视频' : '照片' }}</span>
          <span class="cd-tag date">{{ item.dirDate ?? '日期未知' }}</span>
        </div>
      </template>

      <!-- 本地独有：可勾选 -->
      <template v-else-if="group === 'localOnly'">
        <div
          v-for="item in localRows"
          :key="item.id"
          class="cd-row selectable"
          :class="{ sel: selected.has(item.id) }"
          @click="emit('toggle', item)"
        >
          <span class="cd-check" :class="{ on: selected.has(item.id) }" />
          <div class="cd-thumb">
            <img :src="thumbUrl(item.id, 'grid', item.mtime ?? 0)" alt="" loading="lazy" />
          </div>
          <div class="cd-meta">
            <div class="cd-name">{{ item.filename }}</div>
            <div class="cd-path">{{ item.path }}</div>
            <div v-if="item.duplicate" class="cd-note" :title="item.duplicate.note">
              {{ item.duplicate.summary }}
            </div>
          </div>
          <span v-if="item.type === 'live'" class="cd-tag live">实况</span>
          <span v-else-if="item.type === 'video'" class="cd-tag">视频</span>
          <span class="cd-tag date">
            {{ item.dateTaken.slice(0, 10)
            }}<template v-if="item.size"> · {{ formatBytes(item.size) }}</template>
          </span>
        </div>
      </template>

      <!-- 待确认：只读 + 原因 -->
      <template v-else>
        <div
          v-for="item in reviewRows"
          :key="`${item.reason}:${item.path}`"
          class="cd-row"
          :class="{ selectable: item.id !== null }"
          @click="emit('focus-review', item)"
        >
          <span class="cd-check ghost" />
          <div v-if="item.id !== null" class="cd-thumb">
            <img :src="thumbUrl(item.id, 'grid', 0)" alt="" loading="lazy" />
          </div>
          <div v-else class="cd-thumb cloud" aria-hidden="true">?</div>
          <div class="cd-meta">
            <div class="cd-name">{{ item.filename }}</div>
            <div class="cd-path">{{ item.path }}</div>
            <div class="cd-note">{{ item.note }}</div>
          </div>
          <span class="cd-tag warn">{{ reasonLabel(item.reason) }}</span>
          <button
            v-if="item.id !== null"
            class="cd-link"
            type="button"
            @click="emit('view-in-wall', item.id)"
          >
            查看
          </button>
        </div>
      </template>

      <div v-if="loadingItems" class="cd-loading">加载中…</div>
      <button
        v-else-if="items.length > 0 && items.length < total"
        class="ui-btn cd-more"
        type="button"
        @click="emit('load-more')"
      >
        加载更多（已显示 {{ items.length }} / {{ total }}）
      </button>
      <p v-if="itemError" class="cd-err">{{ itemError }}</p>
    </div>
  </div>
</template>

<style scoped>
/* 高度约束链：.cd-window(定高) → .cd-body(flex:1 + min-height:0 + grid) → .cd-list(flex column)
   → .cd-scroll(flex:1 + overflow:auto)。grid/flex 子项的 min-height 默认是 auto，
   会被内容撑到内容高度，scroll 容器就永远算不出溢出、也就永远不出现滚动条，
   超出的行被 .cd-window 的 overflow:hidden 直接裁掉 —— 表现为「列表滚不动、下面还有项看不到」。
   三处 min-height:0 缺一不可，只写 .cd-scroll 那处不够。 */
.cd-list {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  border-right: 1px solid var(--border-card);
}
.cd-list-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 16px;
  font-size: 10.5px;
  font-weight: 600;
  color: var(--text-3);
  background: var(--surface-soft);
  border-bottom: 1px solid var(--border-card);
  flex-shrink: 0;
}
.cd-list-meta {
  margin-left: auto;
}
.cd-scroll {
  flex: 1;
  min-height: 0;
  overflow: auto;
  overscroll-behavior: contain;
}
.cd-link {
  border: none;
  background: none;
  font: inherit;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--accent);
  cursor: pointer;
  padding: 4px 6px;
  border-radius: 6px;
}
.cd-link:hover {
  background: var(--accent-soft);
}
.cd-link:focus-visible {
  outline: 2px solid var(--accent-strong);
  outline-offset: 2px;
}

.cd-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 16px;
  border-bottom: 1px solid var(--border-soft);
}
.cd-row.selectable {
  cursor: pointer;
}
.cd-row.selectable:hover {
  background: var(--surface-soft);
}
.cd-row.sel {
  background: var(--accent-soft);
}

.cd-check {
  width: 16px;
  height: 16px;
  border-radius: 5px;
  border: 1.5px solid var(--border-card);
  background: var(--bg-panel);
  flex-shrink: 0;
  position: relative;
  cursor: pointer;
}
.cd-check.ghost {
  visibility: hidden;
}
.cd-check.on {
  background: var(--accent);
  border-color: var(--accent);
}
.cd-check.on::after {
  content: '';
  position: absolute;
  left: 4px;
  top: 1px;
  width: 5px;
  height: 9px;
  border-right: 1.6px solid var(--bg-panel);
  border-bottom: 1.6px solid var(--bg-panel);
  transform: rotate(40deg);
}

.cd-thumb {
  width: 46px;
  height: 46px;
  border-radius: 8px;
  background: var(--bg-field);
  flex-shrink: 0;
  overflow: hidden;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--text-3);
  border: 1px solid var(--border-soft);
}
.cd-thumb img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}
.cd-thumb.cloud {
  background: var(--bg-meta);
}

.cd-meta {
  min-width: 0;
  flex: 1;
}
.cd-name {
  font-size: 13px;
  font-weight: 500;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.cd-path {
  font-size: 11px;
  color: var(--text-3);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  margin-top: 2px;
}
.cd-note {
  font-size: 11px;
  color: var(--warn);
  margin-top: 2px;
}

.cd-tag {
  flex-shrink: 0;
  padding: 1px 7px;
  border-radius: 9px;
  font-size: 10px;
  background: var(--bg-field);
  color: var(--text-2);
  white-space: nowrap;
}
.cd-tag.live {
  background: var(--accent-soft);
  color: var(--accent-ink);
}
.cd-tag.warn {
  background: var(--warn-soft);
  color: var(--warn);
}
.cd-tag.date {
  color: var(--text-3);
  background: transparent;
}

.cd-empty {
  padding: 48px 16px;
  text-align: center;
  color: var(--text-3);
  font-size: 12px;
}
.cd-loading {
  padding: 12px;
  text-align: center;
  color: var(--text-3);
  font-size: 12px;
}
.cd-more {
  display: flex;
  margin: 10px auto;
}
.cd-err {
  margin: 10px 16px;
  font-size: 12px;
  color: var(--danger);
}

@media (max-width: 640px) {
  .cd-row {
    padding-left: 12px;
    padding-right: 12px;
  }
  .cd-tag.date {
    display: none;
  }
}
</style>
