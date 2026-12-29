/**
 * 任务总线：全局长任务的一键叫停。
 *
 * 为什么单独一个域文件：`POST /api/tasks/cancel-all` 不针对任何库、也不属于
 * 某个具体 domain（同步 / 导入 / 对齐 / 迁移它全管），它回答的是「现在在跑的那些
 * 能不能都停下来」。前端原先要按当前任务类型猜该调哪个 cancel——用户真正想说的是
 * 「都停下来」，不是「停同步」。
 *
 * 后端刻意不叫 auth：登录会话的中断不是后台任务，一键叫停顺手把人踢出认证
 * 只会让人以为出了故障。
 */
import type { JobKind } from '../types'
import { post } from './http.js'

export interface CancelAllResult {
  /** 已受理取消的任务（顺序与后端任务总线优先级一致） */
  cancelled: JobKind[]
  /** 在跑但停不下来的任务：当前只有扫描，以及已进入收尾全量对账阶段的导入 */
  notCancellable: JobKind[]
  /** 后端拼好的一句话（叫停了哪些 / 哪个停不下来 / 为什么），前端直接展示 */
  message: string
}

/**
 * 一键叫停。
 *
 * 空闲时调用是安全的：后端先看 `busyKinds()`，不会对空闲任务发取消信号
 * （那会把状态写成 cancelled，让下一次启动前的快照看起来像「刚被取消过」），
 * 只回一句「当前没有正在执行的任务」。
 */
export function cancelAllTasks(): Promise<CancelAllResult> {
  // 接口不带参数，但 `post` 统一要求 body（Fastify 那边也不介意收到 `{}`）
  return post<CancelAllResult>('/tasks/cancel-all', {})
}
