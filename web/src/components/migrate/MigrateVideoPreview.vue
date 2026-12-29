<script setup lang="ts">
/**
 * 视频迁移 · 本机原片预览层
 *
 * 从 VideoMigrateDialog.vue 拆出：直接串流本机 icloud/ 里的原片，不下载、不写盘。
 * Esc 关闭由父级的两层 ESC 栈处理，本组件只负责展示与发出关闭事件。
 */
import { videoStreamUrl } from '../../api/client'
import { formatBytes, formatDuration } from '../../utils/format'
import type { MigrateCandidate } from '../../types'
import { dateOf } from './migrateLabels'

defineProps<{
  item: MigrateCandidate
}>()

const emit = defineEmits<{
  close: []
}>()
</script>

<template>
  <div class="mv-preview-layer" role="presentation" @click.self="emit('close')">
    <div class="mv-preview" role="dialog" aria-modal="true" :aria-label="`预览 ${item.filename}`">
      <header class="mv-preview-head">
        <div>
          <strong>{{ item.filename }}</strong>
          <span>
            {{ dateOf(item.dateTaken) }} · {{ formatDuration(item.duration) }} ·
            {{ formatBytes(item.size) }}
          </span>
        </div>
        <button class="mv-close" type="button" aria-label="关闭预览" @click="emit('close')">×</button>
      </header>
      <!-- key 绑定 id：切到另一条时必须重建 video，否则会继续播上一个 -->
      <video
        :key="item.id"
        class="mv-preview-video"
        :src="videoStreamUrl(item.id)"
        controls
        autoplay
        playsinline
      ></video>
      <p class="mv-preview-note">播放的是本机 <code>icloud/</code> 里那份原片，不联网、不写盘。</p>
    </div>
  </div>
</template>

<style scoped>
.mv-close {
  width: 28px;
  height: 28px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--text-2);
  font-size: 18px;
  line-height: 1;
  cursor: pointer;
}
.mv-close:hover {
  color: var(--text-1);
  background: var(--bg-hover);
}
.mv-close:focus-visible {
  outline: 2px solid var(--accent-strong);
  outline-offset: 2px;
}

/* 预览层 */
.mv-preview-layer {
  position: absolute;
  inset: 0;
  display: grid;
  place-items: center;
  background: rgb(0 0 0 / 58%);
  z-index: 2;
}
.mv-preview {
  width: min(760px, calc(100% - 60px));
  border: 1px solid var(--border-card);
  border-radius: 14px;
  background: var(--bg-panel);
  box-shadow: 0 20px 60px rgb(0 0 0 / 28%);
  overflow: hidden;
}
.mv-preview-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 14px;
}
.mv-preview-head strong {
  display: block;
  font-size: 12.5px;
  color: var(--text-1);
}
.mv-preview-head span {
  display: block;
  margin-top: 3px;
  font-size: 10.5px;
  color: var(--text-3);
}
.mv-preview-video {
  display: block;
  width: 100%;
  max-height: 60vh;
  background: #000;
}
.mv-preview-note {
  margin: 0;
  padding: 9px 14px 12px;
  border-top: 1px solid var(--border-soft);
  font-size: 10.5px;
  color: var(--text-2);
}
.mv-preview-note code {
  font-size: 10px;
}
</style>
