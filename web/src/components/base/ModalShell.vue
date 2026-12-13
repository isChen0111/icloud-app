<script setup lang="ts">
/**
 * 弹窗骨架：遮罩 + Teleport + ESC 栈 + 滚动锁。
 *
 * 只管「一层浮层该有的行为」，不管卡片长什么样 —— 卡片是默认插槽，样式仍归调用方。
 * 这样选择是有代价的：没有统一的卡片外观。但现有六七个弹窗的卡片形态差别很大
 * （固定高度窗口 `mv-window`、内容自适应的 `auth-dialog`、纯确认的 `cd-card`），
 * 强行抽一套卡片样式只会在每个调用点上写 `:deep()` 去覆盖，比现在更难读。
 *
 * 统一掉的是四件每一层都必须做对、而且现在各自做错一半的事：
 *   1. 遮罩点击关闭 —— 之前 6 处各写一遍 `@click.self`，注意「点内部按钮时不要连带关闭」
 *      还得靠 `@pointerdown.stop`（GridScroller 的拖拽选择会把 pointerdown 当起点）
 *   2. ESC 关闭 —— 之前三种不同写法，见 useEscapeStack.ts 文件头
 *   3. 滚动锁 —— 之前**一处都没有**：弹窗开着时滚轮仍能滚动背后的照片墙，
 *      触控板上尤其明显（手指在弹窗上滑，动的是底层列表）
 *   4. 层级 —— 之前 100/105/110/120/130/200 六个值散落在各文件里，
 *      嵌套时只能靠读数字判断谁在上面
 *
 * `busy` 是刻意保留的：登录进行中、导入进行中都不允许点遮罩或按 ESC 退出，
 * 否则用户会以为「取消」了，而后台任务还在跑。
 */
import { onBeforeUnmount, onMounted, watch } from 'vue'
import { pushEscapeLayer } from '../../composables/useEscapeStack'

const props = withDefaults(
  defineProps<{
    /** 层级：普通弹窗 300 / 嵌套确认 400 / 全屏遮罩 250。见 lib/layers.ts */
    z?: number
    /** 点遮罩是否关闭。`busy` 为真时一律不关 */
    closeOnBackdrop?: boolean
    /** ESC 是否关闭。`busy` 为真时一律不关 */
    closeOnEsc?: boolean
    /** 忙时屏蔽一切关闭途径（登录中 / 导入中 / 删除中） */
    busy?: boolean
    /** 是否锁背景滚动（嵌套弹窗只在最外层生效，内部用引用计数） */
    lockScroll?: boolean
    /**
     * 内容定位：
     *   - `center`：屏幕居中的弹窗（绝大多数）
     *   - `drawer`：贴右侧的抽屉（详情信息栏）
     */
    align?: 'center' | 'drawer'
    /** ESC 层名，仅用于调试与测试断言 */
    name?: string
  }>(),
  {
    z: 300,
    closeOnBackdrop: true,
    closeOnEsc: true,
    busy: false,
    lockScroll: true,
    align: 'center',
    name: 'modal',
  },
)

const emit = defineEmits<{ close: [] }>()

function requestClose(): void {
  if (props.busy) return
  emit('close')
}

function onBackdropClick(): void {
  if (!props.closeOnBackdrop) return
  requestClose()
}

/* ---------- ESC 栈 ---------- */
let popLayer: (() => void) | null = null

function attach(): void {
  if (popLayer) return
  if (!props.closeOnEsc) return
  popLayer = pushEscapeLayer(props.name, requestClose)
}

function detach(): void {
  popLayer?.()
  popLayer = null
}

/* ---------- 滚动锁（引用计数：嵌套弹窗只锁一次、只解一次） ---------- */
let locked = false

function lock(): void {
  if (!props.lockScroll || locked) return
  locked = true
  acquireScrollLock()
}

function unlock(): void {
  if (!locked) return
  locked = false
  releaseScrollLock()
}

onMounted(() => {
  attach()
  lock()
})

onBeforeUnmount(() => {
  detach()
  unlock()
})

// 运行期改 busy / closeOnEsc 是真实场景：登录流程里 busy 会来回切换，
// 若不在 false→true 时出栈，用户趁 busy 按 ESC 会把正在跑的认证流程关掉
watch(
  () => [props.closeOnEsc, props.busy] as const,
  ([esc, busy]) => {
    if (esc && !busy) attach()
    else detach()
  },
)
</script>

<script lang="ts">
/**
 * 滚动锁的引用计数放在模块作用域。
 *
 * 不用 `@vueuse/core` 的 `useScrollLock`：它是「设了就设了」的开关，两个弹窗叠加时
 * 内层关闭会把 `overflow` 复原，外层还开着但背后能滚了。这里计数到 0 才恢复，
 * 并且**记住原始值**而不是硬写 `''`——以后若有人给 body 设了 `overflow: hidden`
 * 做别的用途，硬写空串会把它抹掉。
 */
let lockCount = 0
let savedOverflow = ''
let savedPaddingRight = ''

function acquireScrollLock(): void {
  lockCount++
  if (lockCount > 1) return
  const body = document.body
  savedOverflow = body.style.overflow
  // 补偿滚动条宽度：不补的话，锁住瞬间内容会向右跳 8~15px（照片墙尤其明显）
  const gap = window.innerWidth - document.documentElement.clientWidth
  savedPaddingRight = body.style.paddingRight
  if (gap > 0) body.style.paddingRight = `${gap}px`
  body.style.overflow = 'hidden'
}

function releaseScrollLock(): void {
  lockCount = Math.max(0, lockCount - 1)
  if (lockCount > 0) return
  document.body.style.overflow = savedOverflow
  document.body.style.paddingRight = savedPaddingRight
}
</script>

<template>
  <Teleport to="body">
    <div
      class="ms-backdrop"
      :class="align"
      :style="{ zIndex: z }"
      role="presentation"
      @pointerdown.stop
      @click.self="onBackdropClick"
    >
      <slot :close="requestClose" />
    </div>
  </Teleport>
</template>

<style scoped>
/*
 * 遮罩只负责铺满 + 定位。背景浓度由这里统一（42%）：
 * 原来 32% / 34% / 42% / 45% 四种，在同一个产品里看不出是有意区分，
 * 更像是每次写的时候随手取的。
 *
 * overflow: auto 是给「内容比屏幕高」的层留的（引导页、失败清单）：
 * 居中 + 超高时浏览器会把顶部裁掉且无法滚到，这里让它能滚。
 */
.ms-backdrop {
  position: fixed;
  inset: 0;
  overflow: auto;
  padding: 24px;
  background: rgb(0 0 0 / 42%);
}
.ms-backdrop.center {
  display: grid;
  /*
   * `safe center` 而不是 `center`：内容比视口高时（失败清单、引导页的完整表单），
   * 普通 center 会把顶部推到视口外且**滚不上去**（溢出部分是负坐标）。safe 在
   * 溢出时退化为 start，配合 overflow: auto 就能从顶部开始读。
   * 不支持该关键字的浏览器会忽略整条声明，退化成默认的 stretch，不至于更坏。
   */
  place-items: safe center;
}
.ms-backdrop.drawer {
  display: flex;
  justify-content: flex-end;
  padding: 0;
}
</style>
