/**
 * 视频迁移：内存任务状态
 *
 * 与 clouddiff/state.ts 同构，单独成文件的原因也一样：`routes/libraries.ts`
 * 的切库守卫要判断「有没有迁移任务在跑」，而它不该被拖进 scanner / icloudpd 那条重依赖链。
 *
 * 模块级单例：物理上同一时刻只有激活库能跑任务，`libraryId` 用于前端判断「这个状态是不是本库的」。
 */
import type { MigratePhase, MigrateStatus } from './types.js'

export interface MigrateState {
  status: MigrateStatus
  phase: MigratePhase
  /** 任务所属库（0 = 无） */
  libraryId: number
  /** 本次预检 id（前端 apply 时回传，防止拿旧结论去执行） */
  runId: string | null
  message: string
  /** 本批次总条数 / 已处理条数（进度条用） */
  total: number
  done: number
  /** 当前正在处理的文件名（进度条下方那行） */
  current: string | null
  /**
   * 用户是否点了停止。
   *
   * 不能像 clouddiff 那样直接拿 `status === 'cancelled'` 当标志位：
   * 迁移在「已删云端、还没搬完」的阶段绝不能停手，status 一旦提前变成 cancelled，
   * `isMigrateBusy()` 就会返回 false，用户可以再发一单，两单同时动同一批文件。
   */
  cancelRequested: boolean
  startedAt: string | null
  finishedAt: string | null
  pid: number | null
}

export const migrateState: MigrateState = {
  status: 'idle',
  phase: 'idle',
  libraryId: 0,
  runId: null,
  message: '',
  total: 0,
  done: 0,
  current: null,
  cancelRequested: false,
  startedAt: null,
  finishedAt: null,
  pid: null,
}

/** 是否有任务在执行（只有 running 算；done / error 可随时重跑） */
export function isMigrateBusy(): boolean {
  return migrateState.status === 'running'
}

/**
 * 是否已被取消。
 * 写成函数的原因同 clouddiff：`await` 前后各查一次时，直接读字段会被 TS 控制流分析判成类型无交集。
 */
export function isMigrateCancelled(): boolean {
  return migrateState.cancelRequested
}

/** 复位（新任务开始 / 取消后） */
export function resetMigrateState(): void {
  migrateState.status = 'idle'
  migrateState.phase = 'idle'
  migrateState.libraryId = 0
  migrateState.runId = null
  migrateState.message = ''
  migrateState.total = 0
  migrateState.done = 0
  migrateState.current = null
  migrateState.cancelRequested = false
  migrateState.startedAt = null
  migrateState.finishedAt = null
  migrateState.pid = null
}
