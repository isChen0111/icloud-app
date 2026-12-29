<script setup lang="ts">
/**
 * 云端对齐检查 · 右侧预览面板
 *
 * 从 CloudDiffDialog.vue 拆出：展示本地独有项的大图/信息、待确认项原因与云端路径，
 * 以及云端独有/空状态的占位说明。
 */
import { thumbUrl } from '../../api/client'
import type { CloudDiffGroup, LocalOnlyItem, ReviewItem } from '../../types'
import { formatBytes, formatTime, isLocalOnly, isReview, reasonLabel } from './cloudDiffHelpers'

defineProps<{
  preview: LocalOnlyItem | ReviewItem | null
  group: CloudDiffGroup
}>()
</script>

<template>
  <aside class="cd-preview">
    <template v-if="preview && isLocalOnly(preview)">
      <div class="cd-big">
        <img :src="thumbUrl(preview.id, 'detail', preview.mtime ?? 0)" alt="" />
      </div>
      <div class="cd-preview-title">{{ preview.filename }}</div>
      <dl class="cd-kv">
        <dt>拍摄</dt>
        <dd>{{ formatTime(preview.dateTaken) }}</dd>
        <dt>类型</dt>
        <dd>
          {{
            preview.type === 'live' ? '实况照片（含配对视频）' : preview.type === 'video' ? '视频' : '照片'
          }}
        </dd>
        <dt>大小</dt>
        <dd>{{ preview.size ? formatBytes(preview.size) : '未知' }}</dd>
        <dt>路径</dt>
        <dd class="break">{{ preview.path }}</dd>
        <dt>状态</dt>
        <dd>{{ preview.duplicate ? '本地重复副本（云端仍有同名原文件）' : '云端已无此项' }}</dd>
        <template v-if="preview.duplicate">
          <dt>备注</dt>
          <dd class="break">{{ preview.duplicate.note }}</dd>
        </template>
      </dl>
      <p v-if="preview.duplicate" class="cd-hint">
        这是本地重复副本，云端仍保留同名原文件「{{
          preview.duplicate.matchedFilename
        }}」。删除只影响本地副本，不影响云端。
      </p>
      <p v-else class="cd-hint">
        勾选后点右下角「删除所选」，文件会从本地磁盘直接删除，不可恢复。iCloud 云端不受影响。
      </p>
    </template>
    <template v-else-if="preview && isReview(preview)">
      <div v-if="preview.id !== null" class="cd-big">
        <img :src="thumbUrl(preview.id, 'detail', 0)" alt="" />
      </div>
      <div class="cd-preview-title">{{ preview.filename }}</div>
      <dl class="cd-kv">
        <dt>原因</dt>
        <dd>{{ reasonLabel(preview.reason) }}</dd>
        <dt>说明</dt>
        <dd>{{ preview.note }}</dd>
        <dt>路径</dt>
        <dd class="break">{{ preview.path }}</dd>
        <dt v-if="preview.cloudPath">云端</dt>
        <dd v-if="preview.cloudPath" class="break">{{ preview.cloudPath }}</dd>
      </dl>
      <p class="cd-hint">这一组不提供自动清理。确认无误后到照片墙手动删除，避免误删还在云端的照片。</p>
    </template>
    <template v-else-if="group === 'cloudOnly'">
      <div class="cd-big placeholder">
        <svg viewBox="0 0 24 24" width="40" height="40" fill="none">
          <path
            d="M7 18h10a4 4 0 0 0 .6-7.96A6 6 0 0 0 6.1 9.4 4.3 4.3 0 0 0 7 18Z"
            stroke="currentColor"
            stroke-width="1.2"
            stroke-linejoin="round"
          />
        </svg>
        <span>本地没有原图，无法预览</span>
      </div>
      <p class="cd-hint">
        这些项只在云端存在，本窗口不提供下载。需要补下载时，请到设置中心的「照片库管理」页使用同步按钮。
      </p>
    </template>
    <template v-else>
      <div class="cd-big placeholder"><span>选一项查看详情</span></div>
      <p class="cd-hint">左侧选中一条，这里会显示大图和文件信息。</p>
    </template>
  </aside>
</template>

<style scoped>
.cd-preview {
  padding: 14px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
  overflow: auto;
}
.cd-big {
  aspect-ratio: 4 / 3;
  border-radius: 10px;
  overflow: hidden;
  background: var(--bg-field);
  flex-shrink: 0;
}
.cd-big img {
  width: 100%;
  height: 100%;
  object-fit: contain;
  display: block;
}
.cd-big.placeholder {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  color: var(--text-3);
  font-size: 12px;
}
.cd-preview-title {
  font-size: 13px;
  font-weight: 600;
  word-break: break-all;
}
.cd-kv {
  display: grid;
  grid-template-columns: 58px 1fr;
  gap: 5px 10px;
  margin: 0;
  font-size: 11.5px;
}
.cd-kv dt {
  color: var(--text-3);
}
.cd-kv dd {
  margin: 0;
  color: var(--text-1);
}
.cd-kv dd.break {
  word-break: break-all;
}
.cd-hint {
  margin: auto 0 0;
  padding: 8px 10px;
  border: 1px solid var(--border-soft);
  border-radius: 8px;
  background: var(--surface-soft);
  font-size: 11px;
  color: var(--text-2);
  line-height: 1.55;
}
@media (max-width: 860px) {
  .cd-preview {
    display: none;
  }
}
</style>
