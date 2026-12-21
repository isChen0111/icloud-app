<script setup lang="ts">
/**
 * ToastHost —— 全局通知的渲染层（挂在 App.vue 根部，只负责画，不含业务）。
 *
 * 定位必须是 fixed：早期 App.vue 的提示条做过顶栏下方的流内元素，一出现就把
 * .view-host 压矮，触发 GridScroller 的 ResizeObserver 重算行高，照片墙会抖一下。
 * 这里沿用 fixed + 居中，完全不参与布局流。
 *
 * z-index 见 utils/layers.ts：高于整页遮罩（设置中心、引导页），低于确认弹窗。
 * 前者是「页面」，页面里的操作结果必须能看见；后者是「正在做的决定」，
 * 通知飘在上面会分走注意力。原来写死 60（比整页遮罩还低），设置页里删库的提示
 * 就被压在遮罩底下了。
 */
import { ref } from 'vue'
import { toast, toastItems } from '../stores/toast'
import type { ToastKind } from '../stores/toast'
import { Z } from '../utils/layers'

/** 展开了详情的通知 id（默认折叠，长文案才不会糊住照片墙） */
const expanded = ref<Set<number>>(new Set())

function toggleDetail(id: number): void {
  const next = new Set(expanded.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  expanded.value = next
}

function close(id: number): void {
  toast.dismiss(id)
  if (expanded.value.has(id)) {
    const next = new Set(expanded.value)
    next.delete(id)
    expanded.value = next
  }
}

/** 无障碍读屏用的语义标签 */
const LABEL: Record<ToastKind, string> = {
  success: '成功',
  warn: '注意',
  error: '失败',
  loading: '进行中',
  info: '提示',
}
</script>

<template>
  <div class="toast-host" aria-live="polite">
    <TransitionGroup name="toast-pop">
      <div v-for="t in toastItems" :key="t.id" class="toast-item" :class="t.kind" role="status">
        <span class="toast-icon" aria-hidden="true">
          <!-- loading：旋转圆环（不确定进度，绝不显示百分比——icloudpd 不吐逐条进度，谎报更糟） -->
          <svg
            v-if="t.kind === 'loading'"
            class="spin"
            width="15"
            height="15"
            viewBox="0 0 24 24"
            fill="none"
          >
            <circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="2.2" opacity="0.25" />
            <path d="M21 12a9 9 0 0 0-9-9" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" />
          </svg>
          <!-- success -->
          <svg v-else-if="t.kind === 'success'" width="15" height="15" viewBox="0 0 24 24" fill="none">
            <circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="1.8" />
            <path
              d="m8 12.3 2.7 2.7L16 9.7"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
          </svg>
          <!-- warn -->
          <svg v-else-if="t.kind === 'warn'" width="15" height="15" viewBox="0 0 24 24" fill="none">
            <path
              d="M12 3.6 21.2 19.8H2.8L12 3.6Z"
              stroke="currentColor"
              stroke-width="1.8"
              stroke-linejoin="round"
            />
            <path d="M12 9.5v4.2" stroke="currentColor" stroke-width="2" stroke-linecap="round" />
            <circle cx="12" cy="16.6" r="1.1" fill="currentColor" />
          </svg>
          <!-- error -->
          <svg v-else-if="t.kind === 'error'" width="15" height="15" viewBox="0 0 24 24" fill="none">
            <circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="1.8" />
            <path d="m9 9 6 6M15 9l-6 6" stroke="currentColor" stroke-width="2" stroke-linecap="round" />
          </svg>
          <!-- info -->
          <svg v-else width="15" height="15" viewBox="0 0 24 24" fill="none">
            <circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="1.8" />
            <path d="M12 11v5.2" stroke="currentColor" stroke-width="2" stroke-linecap="round" />
            <circle cx="12" cy="7.8" r="1.1" fill="currentColor" />
          </svg>
        </span>

        <div class="toast-body">
          <span class="toast-msg">{{ t.message }}</span>
          <p v-if="t.detail && expanded.has(t.id)" class="toast-detail">{{ t.detail }}</p>
        </div>

        <button v-if="t.detail" type="button" class="toast-link" @click="toggleDetail(t.id)">
          {{ expanded.has(t.id) ? '收起' : '详情' }}
        </button>

        <!-- loading 不给关闭按钮：它代表一个正在进行的操作，关掉之后结果就无处汇报了 -->
        <button
          v-if="t.timeout === 0 && t.kind !== 'loading'"
          type="button"
          class="toast-close"
          :aria-label="`关闭${LABEL[t.kind]}提示`"
          @click="close(t.id)"
        >
          ×
        </button>
      </div>
    </TransitionGroup>
  </div>
</template>

<style scoped>
/*
 * 位置放在**底部居中**，不再贴顶。
 *
 * 放在 top:56px 时正好压在照片墙的「全部 / 实况 / 视频」筛选条上——一条通知
 * 盖住一排可点的控件，比它本身长什么样更难看。顶部往下就是照片墙的日期分组，
 * 也没有空隙。底部悬浮是系统级通知的通行位置（Google Photos / Apple Photos 都这样），
 * 既避开导航，又落在视线自然停留的地方。
 */
.toast-host {
  position: fixed;
  bottom: 28px;
  left: 50%;
  transform: translateX(-50%);
  z-index: v-bind('Z.toast');
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  max-width: calc(100vw - 32px);
  pointer-events: none; /* 空白区域不挡照片墙的点击 */
}
/*
 * 宽度随内容走（早些时候写死 560px + width:100%，一句「正在删除 1 项」被拉成
 * 一条横贯屏幕的白膏药，右侧全是空）。上限 420px，长文案自己换行。
 */
.toast-item {
  position: relative;
  display: flex;
  align-items: flex-start;
  gap: 10px;
  max-width: min(420px, calc(100vw - 32px));
  padding: 10px 12px 10px 10px;
  border: 1px solid var(--border-card);
  border-radius: 12px;
  /* 实色不透明：浮在照片上看时半透明背景会被照片颜色污染，边框也就形同虚设 */
  background: var(--bg-panel);
  box-shadow:
    0 1px 2px color-mix(in srgb, var(--text-1) 7%, transparent),
    var(--shadow);
  color: var(--text-1);
  font-size: 12.5px;
  line-height: 1.5;
  overflow: hidden; /* 裁掉 loading 走条的溢出 */
  pointer-events: auto; /* 条本身可点（关闭/详情） */
}
/* 图标做成带色底的小方块：既是视觉锚点，也把语义交给底色而不是那根 2px 细线 */
.toast-icon {
  flex: 0 0 auto;
  display: grid;
  place-items: center;
  width: 24px;
  height: 24px;
  margin-top: -2px; /* 24px 方块与 19px 文字行视觉对齐 */
  border-radius: 7px;
}
.toast-item.success .toast-icon {
  color: var(--ok);
  background: color-mix(in srgb, var(--ok) 14%, transparent);
}
.toast-item.warn .toast-icon {
  color: var(--warn);
  background: color-mix(in srgb, var(--warn) 16%, transparent);
}
.toast-item.error .toast-icon {
  color: var(--danger);
  background: color-mix(in srgb, var(--danger) 14%, transparent);
}
.toast-item.info .toast-icon,
.toast-item.loading .toast-icon {
  color: var(--accent-strong);
  background: color-mix(in srgb, var(--accent-strong) 13%, transparent);
}

/* 不确定进度的走条：比单看一个转圈更能表达「还在跑」，且不谎报百分比 */
.toast-item.loading::after {
  content: '';
  position: absolute;
  bottom: 0;
  left: 0;
  width: 45%;
  height: 2px;
  background: linear-gradient(90deg, transparent, var(--accent), transparent);
  animation: toast-sweep 1.5s cubic-bezier(0.4, 0, 0.2, 1) infinite;
}

.toast-body {
  flex: 1 1 auto;
  min-width: 0;
}
.toast-msg {
  display: block;
  word-break: break-word;
}
/* 详情：等宽留白 + 可滚动，失败原因逐条列出时不撑爆通知条 */
.toast-detail {
  margin: 6px 0 0;
  padding: 7px 9px;
  border-radius: 7px;
  background: var(--bg-field);
  color: var(--text-2);
  font-size: 11.5px;
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 160px;
  overflow-y: auto;
}

.toast-link,
.toast-close {
  flex: 0 0 auto;
  border: none;
  background: none;
  color: var(--accent-ink);
  font-size: 12px;
  font-family: inherit;
  cursor: pointer;
  padding: 1px 2px;
  line-height: 1.4;
}
.toast-link:hover,
.toast-close:hover {
  text-decoration: underline;
}
.toast-link:focus-visible,
.toast-close:focus-visible {
  outline: 2px solid var(--accent-strong);
  outline-offset: 2px;
  border-radius: 4px;
}
.toast-close {
  color: var(--text-3);
  font-size: 15px;
  padding: 0 2px;
}

/* 进出场：下方 8px 滑入 + 淡入（位置在底部，从下往上更符合方向感） */
.toast-pop-enter-active,
.toast-pop-leave-active {
  transition:
    opacity 0.18s ease,
    transform 0.18s ease;
}
.toast-pop-enter-from,
.toast-pop-leave-to {
  opacity: 0;
  transform: translateY(8px) scale(0.98);
}
.toast-pop-move {
  transition: transform 0.18s ease;
}

.spin {
  animation: toast-spin 0.9s linear infinite;
}
@keyframes toast-spin {
  to {
    transform: rotate(360deg);
  }
}
@keyframes toast-sweep {
  from {
    transform: translateX(-100%);
  }
  to {
    transform: translateX(320%);
  }
}
@media (prefers-reduced-motion: reduce) {
  .spin,
  .toast-item.loading::after {
    animation: none;
  }
  .toast-pop-enter-active,
  .toast-pop-leave-active,
  .toast-pop-move {
    transition: none;
  }
}
</style>
