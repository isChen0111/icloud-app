<!--
  同步按钮（共享组件：主界面顶栏 + 设置中心每库共用，保证视觉/文案/状态机完全一致）

  状态优先级：busy（执行中·可取消）> picked（已选待执行）> idle（同步▾菜单）
  - busy：本库任务执行中（含 waiting_retry），点击 emit cancel
  - picked：已选全量/增量待执行，点击 emit run
  - idle：「iCloud 同步」主按钮 + 全量/增量菜单，选择 emit pick(kind)
  - disabled：仅视觉灰显（其他库任务占用），菜单仍可点开，点执行由后端 409 提示
  - locked：硬锁（本库未链接 iCloud / 会话过期），菜单不展开、点执行无反应，
    title 说明原因。与 disabled 的区别：disabled 是「后端会拦，先让用户看到」，
    locked 是「这一步根本不该发起」，由前端就地阻断。

  曾经还有一个 starting「启动中…」占位态，用于「点了执行、但 5 秒轮询还没确认 running」
  的窗口期。现在 startSync 的响应本身就带回 status='running' 并直接写进快照，
  按钮立刻进 busy，不再需要这个中间态。
-->
<template>
  <div class="sync-btn-wrap">
    <!-- 执行中：按钮回归操作本质，只显示「取消」；具体状态由按钮下方状态行展示。
         收尾阶段（下载已结束、正在做最终全量扫描）不可取消，按钮变灰显示「收尾中…」 -->
    <button
      v-if="busy"
      class="ui-btn ui-btn-danger sync-btn cancel"
      type="button"
      :disabled="finalizing"
      @click="!finalizing && $emit('cancel')"
    >
      <span class="spinner" />
      <span>{{ finalizing ? '收尾中…' : '取消' }}</span>
    </button>
    <div v-if="busy" class="sync-prog" aria-hidden="true" />

    <!-- 已选待执行 -->
    <button
      v-else-if="picked"
      class="ui-btn ui-btn-primary sync-btn primary"
      type="button"
      @click="$emit('run')"
    >
      <span class="ico">
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M5 3.2v9.6L13 8 5 3.2Z" />
        </svg>
      </span>
      <span>执行 · {{ picked === 'inc' ? '增量同步' : '全量拉取' }}</span>
    </button>

    <!-- 空闲：有中断恢复态时优先显示「继续拉取」，旁边保留同步方式菜单 -->
    <template v-else>
      <button
        v-if="resume && !locked"
        class="ui-btn ui-btn-primary sync-btn primary resume"
        type="button"
        @click="onResumeClick"
      >
        <span class="ico">
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M5 3.2v9.6L13 8 5 3.2Z" />
          </svg>
        </span>
        <span>继续拉取</span>
      </button>
      <button
        class="ui-btn sync-btn"
        :class="{ disabled: disabled || locked, 'resume-menu-toggle': resume && !locked }"
        type="button"
        :aria-expanded="menuOpen"
        :aria-label="resume && !locked ? '其他同步方式' : undefined"
        :aria-disabled="locked || undefined"
        :title="locked ? lockedHint : resume && !locked ? '其他同步方式' : undefined"
        @click="onMainClick"
      >
        <template v-if="resume && !locked">
          <svg class="chev" :class="{ open: menuOpen }" viewBox="0 0 12 12" aria-hidden="true">
            <path d="m3 4.5 3 3 3-3" />
          </svg>
        </template>
        <template v-else>
          <span class="ico">
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M6.5 17a4 4 0 0 1-.8-7.9A5.5 5.5 0 0 1 17 8.6a3.5 3.5 0 0 1-.5 8.4" />
              <path d="m9.5 13 2.5 2.5 2.5-2.5M12 15.5v-6" />
            </svg>
          </span>
          <span>iCloud 同步</span>
          <svg class="chev" :class="{ open: menuOpen }" viewBox="0 0 12 12" aria-hidden="true">
            <path d="m3 4.5 3 3 3-3" />
          </svg>
        </template>
      </button>
      <!-- P2-13：菜单移出主按钮，避免 <button> 嵌套 <button>（HTML 会做 DOM 修正，
           点击菜单项冒泡回主按钮的 @click 会把菜单又翻回打开） -->
      <div v-if="menuOpen" class="sync-menu" role="menu">
        <button type="button" role="menuitem" @click="choose('full')">
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M7 18a4.5 4.5 0 0 1-.8-8.9A5.5 5.5 0 0 1 17.4 9.5 3.8 3.8 0 0 1 17 17" />
            <path d="M12 12v6" />
            <path d="m9 15.5 3 3 3-3" />
          </svg>
          全量拉取
        </button>
        <button type="button" role="menuitem" @click="choose('inc')">
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M12 5v14" />
            <path d="M5 12h14" />
          </svg>
          增量同步
        </button>
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'

const props = withDefaults(
  defineProps<{
    /** 本库任务执行中（含 waiting_retry） */
    busy: boolean
    /** 下载已结束，正在做收尾全量扫描并恢复监听（不可取消） */
    finalizing?: boolean
    /** 已选待执行类型 */
    picked?: 'full' | 'inc' | null
    /** 仅视觉灰显（其他库任务占用），不禁用菜单点击 */
    disabled?: boolean
    /** 硬锁：未链接/会话过期，点击不展开菜单（前端就地阻断） */
    locked?: boolean
    /** locked 时的原因说明（按钮 title） */
    lockedHint?: string
    /** 同步中断后有可恢复任务：显示主按钮「继续拉取」（内部由调用方按全量补漏启动） */
    resume?: boolean
  }>(),
  {
    picked: null,
    finalizing: false,
    disabled: false,
    locked: false,
    lockedHint: '请先登录 iCloud',
    resume: false,
  },
)

const emit = defineEmits<{
  pick: [kind: 'full' | 'inc']
  run: []
  cancel: []
  resume: []
}>()

const menuOpen = ref(false)

/** locked 时按钮不响应：连菜单都不给展开，避免「点了没反应也不知为什么」 */
function onMainClick(): void {
  if (props.locked) return
  menuOpen.value = !menuOpen.value
}

function onResumeClick(): void {
  menuOpen.value = false
  if (props.locked) return
  emit('resume')
}

function choose(kind: 'full' | 'inc'): void {
  menuOpen.value = false
  if (props.locked) return
  emit('pick', kind)
}

// 链接状态可能在本组件展开菜单期间变化（例如另一个库刚完成认证）：
// 一旦锁上就立刻收起菜单，避免留下一个能点但会被后端 409 的入口。
watch(
  () => props.locked,
  (v) => {
    if (v) menuOpen.value = false
  },
)
</script>

<style scoped>
.sync-btn-wrap {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}
.sync-btn {
  min-width: 138px;
  cursor: pointer;
  user-select: none;
}
.sync-btn.disabled {
  opacity: 0.6;
  cursor: not-allowed;
}
.ui-btn.sync-btn.disabled:hover {
  border-color: var(--border);
  background: var(--bg-panel);
  color: var(--text-1);
  box-shadow: 0 1px 2px rgb(15 23 42 / 4%);
}
.sync-btn .ico {
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
  color: inherit;
  margin-top: 1px;
}
.sync-btn .ico svg {
  width: 12px;
  height: 12px;
  fill: none;
  stroke: currentColor;
  stroke-width: 2;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.sync-btn .chev {
  width: 11px;
  height: 11px;
  flex-shrink: 0;
  stroke-width: 2;
  transition: transform 0.18s ease;
}
.sync-btn .chev.open {
  transform: rotate(180deg);
}
.sync-btn.cancel {
  min-width: 64px;
}
.ui-btn.sync-btn.resume {
  min-width: 106px;
}
.sync-btn.resume-menu-toggle {
  min-width: 0;
  padding-left: 8px;
  padding-right: 8px;
}
.ui-btn.sync-btn.cancel:disabled {
  opacity: 1;
  cursor: default;
  border-color: var(--accent-line);
  background: var(--accent-soft);
  color: var(--accent-ink);
  box-shadow: none;
}
.sync-btn .spinner {
  display: inline-block;
  width: 12px;
  height: 12px;
  flex-shrink: 0;
  border: 2px solid color-mix(in srgb, currentColor 25%, transparent);
  border-top-color: currentColor;
  border-radius: 50%;
  animation: sync-spin 0.8s linear infinite;
}
@keyframes sync-spin {
  to {
    transform: rotate(360deg);
  }
}
/* 执行中行内进度条（按钮下方 2px 渐变推进） */
.sync-prog {
  position: absolute;
  left: 0;
  top: calc(100% + 3px);
  height: 2px;
  /* 跟按钮等宽：按钮文案从「同步」改成「iCloud 同步」后会变宽，写死 138px 会短一截 */
  width: 100%;
  border-radius: 2px;
  background: linear-gradient(90deg, var(--accent), color-mix(in srgb, var(--accent) 55%, var(--bg-panel)));
  animation: sync-prog-slide 2.6s linear infinite;
  z-index: 32;
  pointer-events: none;
}
@keyframes sync-prog-slide {
  0% {
    transform: scaleX(0);
    transform-origin: left;
  }
  55% {
    transform: scaleX(0.9);
    transform-origin: left;
  }
  100% {
    transform: scaleX(0.9) translateX(30px);
    transform-origin: left;
  }
}
.sync-menu {
  position: absolute;
  top: calc(100% + 6px);
  left: 0;
  min-width: 138px;
  background: var(--bg-panel);
  border: 1px solid var(--border-card);
  border-radius: 8px;
  box-shadow: var(--shadow);
  z-index: 31;
  padding: 4px;
  font-size: 11px;
  animation: sync-pop 0.12s ease;
}
@keyframes sync-pop {
  from {
    opacity: 0;
    transform: translateY(-3px);
  }
  to {
    opacity: 1;
    transform: none;
  }
}
.sync-menu button {
  display: flex;
  align-items: center;
  gap: 7px;
  width: 100%;
  padding: 6px 10px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--text-1);
  font: inherit;
  font-size: 11px;
  text-align: left;
  white-space: nowrap;
  cursor: pointer;
}
.sync-menu button:focus-visible {
  outline: 2px solid var(--accent-strong);
  outline-offset: -2px;
}
.sync-menu button:hover {
  background: var(--accent-soft);
  color: var(--accent-ink);
}
.sync-menu button svg {
  width: 12px;
  height: 12px;
  flex-shrink: 0;
  fill: none;
  stroke: var(--text-3);
  stroke-width: 2;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.sync-menu button:hover svg {
  stroke: var(--accent-ink);
}
@media (prefers-reduced-motion: reduce) {
  .sync-btn .chev,
  .sync-menu {
    transition: none;
    animation: none;
  }
  .sync-btn .spinner,
  .sync-prog {
    animation: none;
  }
}
</style>
