/**
 * ESC 键的层栈（全局单例）。
 *
 * 改造前每处弹窗各自 `window.addEventListener('keydown', ..., true)`，再用
 * `stopPropagation` / `stopImmediatePropagation` 互相压制，还得手写「父层记得判断子层是否打开」：
 *
 *   - `ConfirmDialog` 用 stopImmediatePropagation + 注释「调用方必须自行判断」；
 *   - `OnboardingView` 用 `!authOpen && !importOpen && !ask` 三个条件；
 *   - `DetailView` 用 `infoOpen` 判断；
 *   - `DeleteConfirm` 用 capture 抢在 `GridScroller` 之前。
 *
 * 这些做法都对，但每加一层就要回去给所有下层补一个条件（漏一处就是「按 ESC 关掉两层」）。
 * 这里改成显式的栈：**只有最后压入的那一层响应**，其余层根本不会被调用，下层也就不必
 * 知道上面有没有东西。
 *
 * 两个必须守住的细节：
 *
 * 1. 监听放在 window 的**捕获**阶段，并 `stopImmediatePropagation`。keydown 的 target 是
 *    聚焦元素，window 在捕获路径上先于所有冒泡监听执行，所以底层的「ESC 清空选中」
 *    （GridScroller）、「ESC 返回网格」（GridView）不会在弹窗开着时被顺手触发。
 * 2. 强制 `preventDefault`：ESC 在部分浏览器里会退出全屏/停止加载，弹窗场景下这些副作用
 *    都是意外。
 *
 * 不引 `@vueuse` 的 `onKeyStroke`：它按组件注册监听、无法表达「只让栈顶响应」，
 * 而这正是这里的全部意义。
 */

/** 每层只需要回答「被关掉时做什么」 */
export interface EscapeLayer {
  /** 层名，仅用于调试与测试断言（不参与逻辑） */
  name: string
  close: () => void
}

const layers: EscapeLayer[] = []
let installed = false

function onKeydown(e: KeyboardEvent): void {
  if (e.key !== 'Escape' || layers.length === 0) return
  const top = layers[layers.length - 1]!
  // 先掐断传播再回调：close() 里可能同步卸载组件、改状态，
  // 顺序反了会让下层监听在本轮事件里仍然跑一次
  e.stopImmediatePropagation()
  e.preventDefault()
  top.close()
}

function install(): void {
  if (installed) return
  installed = true
  window.addEventListener('keydown', onKeydown, true)
}

/**
 * 压入一层。返回出栈函数（幂等，重复调用无副作用）。
 *
 * 用法上必须与组件生命周期对齐：`onMounted` 压栈、`onBeforeUnmount` 出栈。
 * 用 `onBeforeUnmount` 而不是 `onUnmounted`：卸载过程中若还有一次 keydown，
 * 已经拿掉的那层不该再响应。
 */
export function pushEscapeLayer(name: string, close: () => void): () => void {
  const layer: EscapeLayer = { name, close }
  layers.push(layer)
  install()
  return () => {
    const i = layers.lastIndexOf(layer)
    if (i >= 0) layers.splice(i, 1)
  }
}

/** 当前栈深度（测试用：断言「打开弹窗后确实只多一层」） */
export function escapeLayerDepth(): number {
  return layers.length
}

/** 栈顶层的名字（测试用；空栈返回 null） */
export function topEscapeLayerName(): string | null {
  return layers.length === 0 ? null : layers[layers.length - 1]!.name
}

/** 清空并卸下全局监听（仅测试用：避免用例之间互相污染） */
export function resetEscapeStack(): void {
  layers.length = 0
  if (installed) {
    window.removeEventListener('keydown', onKeydown, true)
    installed = false
  }
}
