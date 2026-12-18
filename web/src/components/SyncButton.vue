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
      class="sync-btn cancel"
      type="button"
      :disabled="finalizing"
      @click="!finalizing && $emit('cancel')"
    >
      <span class="spinner" />
      <span>{{ finalizing ? '收尾中…' : '取消' }}</span>
    </button>
    <div v-if="busy" class="sync-prog" aria-hidden="true" />

    <!-- 已选待执行 -->
    <button v-else-if="picked" class="sync-btn primary" type="button" @click="$emit('run')">
      <span class="ico">
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M5 3.2v9.6L13 8 5 3.2Z" />
        </svg>
      </span>
      <span>执行 · {{ picked === 'inc' ? '增量同步' : '全量拉取' }}</span>
    </button>

    <!-- 空闲：同步 ▾ 菜单 -->
    <template v-else>
      <button
        class="sync-btn"
        :class="{ disabled: disabled || locked }"
        type="button"
        :aria-expanded="menuOpen"
        :aria-disabled="locked || undefined"
        :title="locked ? lockedHint : undefined"
        @click="onMainClick"
      >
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
  }>(),
  {
    picked: null,
    finalizing: false,
    disabled: false,
    locked: false,
    lockedHint: '请先登录 iCloud',
  },
)

const emit = defineEmits<{
  pick: [kind: 'full' | 'inc']
  run: []
  cancel: []
}>()

const menuOpen = ref(false)

/** locked 时按钮不响应：连菜单都不给展开，避免「点了没反应也不知为什么」 */
function onMainClick(): void {
  if (props.locked) return
  menuOpen.value = !menuOpen.value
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
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 26px;
  padding: 0 12px;
  min-width: 138px;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: var(--bg-panel);
  color: var(--text-1);
  font: inherit;
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
  cursor: pointer;
  user-select: none;
  box-shadow: 0 1px 2px rgb(15 23 42 / 4%);
  transition: all 0.18s ease;
}
.sync-btn:hover {
  border-color: #4384ee;
  color: #4384ee;
  box-shadow: 0 2px 6px rgb(10 132 255 / 12%);
}
.sync-btn.disabled {
  opacity: 0.6;
  cursor: not-allowed;
}
.sync-btn.disabled:hover {
  border-color: var(--border);
  color: var(--text-1);
  box-shadow: none;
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
  transition: transform 0.18s ease;
}
.sync-btn .chev.open {
  transform: rotate(180deg);
}
.sync-btn.primary {
  border-color: #4384ee;
  background: #4384ee;
  color: #fff;
}
.sync-btn.primary:hover {
  background: #3577dc;
  color: #fff;
}
.sync-btn.cancel {
  min-width: 64px;
  background: rgb(208 82 69 / 8%);
  border-color: #d05245;
  color: #d05245;
}
.sync-btn.cancel:hover {
  background: #d05245;
  border-color: #d05245;
  color: #fff;
  box-shadow: 0 2px 6px rgb(208 82 69 / 20%);
}
.sync-btn.cancel:disabled {
  opacity: 0.62;
  cursor: not-allowed;
  background: rgb(67 132 238 / 8%);
  border-color: #4384ee;
  color: #4384ee;
  box-shadow: none;
}
.sync-btn.cancel .spinner {
  border-color: rgb(208 82 69 / 25%);
  border-top-color: #d05245;
}
.sync-btn .spinner {
  display: inline-block;
  width: 12px;
  height: 12px;
  flex-shrink: 0;
  border: 2px solid rgb(67 132 238 / 25%);
  border-top-color: #4384ee;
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
  background: linear-gradient(90deg, #4384ee, #7cc2ff);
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
  border: 1px solid var(--border);
  border-radius: 8px;
  box-shadow: 0 6px 18px rgb(15 23 42 / 14%);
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
.sync-menu button:hover {
  background: rgb(67 132 238 / 9%);
  color: #4384ee;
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
  stroke: #4384ee;
}
</style>
