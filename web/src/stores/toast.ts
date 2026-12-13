/**
 * 全局轻量通知（toast）的唯一状态源。
 *
 * 为什么不用 window.alert：原生弹窗会阻塞渲染、样式完全不受控（就是截图里那个
 * 「localhost:5173 显示」的系统框），和界面风格彻底脱节。删除这类操作后端要跑
 * 十几秒到几分钟，结果必须以**非阻塞**方式落到页面里，用户才能一边等一边继续浏览。
 *
 * 为什么单独一个 store，而不是复用 App.vue 里那条 syncError：syncError 是「同步失败」
 * 专属的一次性错误条，业务方（照片墙 / 详情页 / 迁移弹窗）都要发通知，塞进 App 里
 * 会互相覆盖，也没法同时存在两条（比如「删除进行中」+「另一批云端失败」）。
 *
 * 支持 loading 态并允许 update：删除流程先把进度条 push 进来，结果回来后原地改成
 * 成功/失败，位置不跳动，用户视线不用重新找。
 */
import { readonly, ref } from 'vue'

export type ToastKind = 'success' | 'warn' | 'error' | 'loading' | 'info'

export interface ToastItem {
  id: number
  kind: ToastKind
  message: string
  /** 折叠的补充说明（失败原因逐条），用户点「详情」才展开，避免长文案糊住照片墙 */
  detail?: string
  /** 毫秒；0 = 常驻，必须手动关 */
  timeout: number
}

export interface ToastOptions {
  kind?: ToastKind
  message: string
  detail?: string
  timeout?: number
}

/** 同时最多堆叠 3 条，超出淘汰最早的（再多就把照片墙挡住了） */
const MAX_VISIBLE = 3

/** success / info 自动消失；warn / error 强提示不自己跑掉，等用户看完手动关 */
const DEFAULT_TIMEOUT: Record<ToastKind, number> = {
  success: 3000,
  info: 3000,
  warn: 0,
  error: 0,
  loading: 0,
}

const items = ref<ToastItem[]>([])
const timers = new Map<number, number>()
let seq = 0

function clearTimer(id: number): void {
  const t = timers.get(id)
  if (t !== undefined) {
    window.clearTimeout(t)
    timers.delete(id)
  }
}

function dismiss(id: number): void {
  clearTimer(id)
  items.value = items.value.filter((x) => x.id !== id)
}

function schedule(id: number, timeout: number): void {
  clearTimer(id)
  if (timeout > 0)
    timers.set(
      id,
      window.setTimeout(() => dismiss(id), timeout),
    )
}

function push(opts: ToastOptions): number {
  const id = ++seq
  const kind = opts.kind ?? 'info'
  const timeout = opts.timeout ?? DEFAULT_TIMEOUT[kind]
  items.value = [...items.value, { id, kind, message: opts.message, detail: opts.detail, timeout }]
  // 超限时优先淘汰非 loading 的那条：loading 通常是长任务进度，被挤掉用户就看不见了
  while (items.value.length > MAX_VISIBLE) {
    const victim = items.value.find((x) => x.kind !== 'loading') ?? items.value[0]
    dismiss(victim.id)
  }
  schedule(id, timeout)
  return id
}

/**
 * 就地更新一条通知（典型用法：loading → success/error）。
 *
 * 只在 patch 里带了 kind 时才重置 timeout，否则「更新文案」会把常驻的 warn 变成自动消失。
 */
function update(id: number, patch: Partial<ToastOptions>): void {
  const cur = items.value.find((x) => x.id === id)
  if (!cur) return
  const kind = patch.kind ?? cur.kind
  const timeout = patch.timeout ?? (patch.kind ? DEFAULT_TIMEOUT[kind] : cur.timeout)
  items.value = items.value.map((x) =>
    x.id === id
      ? { ...x, kind, message: patch.message ?? x.message, detail: patch.detail ?? x.detail, timeout }
      : x,
  )
  schedule(id, timeout)
}

export const toast = {
  push,
  update,
  dismiss,
  success: (message: string, detail?: string): number => push({ kind: 'success', message, detail }),
  info: (message: string, detail?: string): number => push({ kind: 'info', message, detail }),
  warn: (message: string, detail?: string): number => push({ kind: 'warn', message, detail }),
  error: (message: string, detail?: string): number => push({ kind: 'error', message, detail }),
  loading: (message: string): number => push({ kind: 'loading', message }),
}

/** 只读暴露给渲染层；组件不要直接改 items */
export const toastItems = readonly(items)
