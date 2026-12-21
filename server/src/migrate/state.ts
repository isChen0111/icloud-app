/**
 * 视频迁移：按库隔离的内存任务状态
 *
 * 2026-12-17 多库运行时：每个库独立维护迁移状态；同库互斥，不同库在资源预算内排队。
 * 业务代码仍通过上下文感知的 `migrateState` 读写。
 */
import type { MigratePhase, MigrateStatus } from './types.js'
import { createScopedState, currentStateKey } from '../core/scopedState.js'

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
   * 不能直接拿 `status === 'cancelled'` 当标志位：迁移在「已删云端、还没搬完」的阶段
   * 绝不能停手，status 提前变 cancelled 会让 isMigrateBusy() 变 false，用户可以再发一单。
   */
  cancelRequested: boolean
  startedAt: string | null
  finishedAt: string | null
  pid: number | null
}

function emptyMigrateState(libraryId: number): MigrateState {
  return {
    status: 'idle',
    phase: 'idle',
    libraryId,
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
}

const migrateStates = createScopedState<MigrateState>(emptyMigrateState)

/** 当前作用域库的迁移状态（上下文感知 Proxy） */
export const migrateState: MigrateState = migrateStates.proxy

/** 显式取某库的迁移状态（跨库查询用） */
export function migrateStateOf(libraryId: number): MigrateState {
  return migrateStates.get(libraryId)
}

/** 当前库是否有迁移任务在执行（只有 running 算） */
export function isMigrateBusy(): boolean {
  return migrateStates.get(currentStateKey()).status === 'running'
}

/** 当前库任务是否已请求取消 */
export function isMigrateCancelled(): boolean {
  return migrateStates.get(currentStateKey()).cancelRequested
}

/** 复位当前作用域库的迁移状态 */
export function resetMigrateState(): void {
  const key = currentStateKey()
  Object.assign(migrateStates.get(key), emptyMigrateState(key))
}

/** 删除库时释放其状态对象 */
export function disposeMigrateState(libraryId: number): void {
  migrateStates.clear(libraryId)
}
