/**
 * 云端对齐检查：按库隔离的内存任务状态
 *
 * 2026-12-17 多库运行时：每个库独立维护一份对比状态；同库互斥，不同库由全局资源
 * 调度器控制并发。业务代码仍通过上下文感知的 `cloudDiffState` 读写。
 */
import { createScopedState, currentStateKey } from '../core/scopedState.js'

export type CloudDiffStatus = 'idle' | 'running' | 'done' | 'error' | 'cancelled'

/** 任务阶段：扫描本地 → 拉云端清单 → 对比 → 落盘 */
export type CloudDiffPhase = 'idle' | 'scanning' | 'listing' | 'comparing' | 'saving'

export interface CloudDiffState {
  status: CloudDiffStatus
  phase: CloudDiffPhase
  /** 任务所属库（0 = 无） */
  libraryId: number
  /** 本次对比 id（兼作探针目录名与报告文件名） */
  runId: string | null
  message: string
  /** 已解析的云端条目数（listing 阶段递增） */
  cloudFiles: number
  /** 本地 icloud 文件数（comparing 阶段回填） */
  localFiles: number
  startedAt: string | null
  finishedAt: string | null
  pid: number | null
}

function emptyCloudDiffState(libraryId: number): CloudDiffState {
  return {
    status: 'idle',
    phase: 'idle',
    libraryId,
    runId: null,
    message: '',
    cloudFiles: 0,
    localFiles: 0,
    startedAt: null,
    finishedAt: null,
    pid: null,
  }
}

const cloudDiffStates = createScopedState<CloudDiffState>(emptyCloudDiffState)

/** 当前作用域库的对比状态（上下文感知 Proxy） */
export const cloudDiffState: CloudDiffState = cloudDiffStates.proxy

/** 显式取某库的对比状态（跨库查询用） */
export function cloudDiffStateOf(libraryId: number): CloudDiffState {
  return cloudDiffStates.get(libraryId)
}

/** 当前库是否有对比任务在执行（running 才算；done/error 可随时重跑） */
export function isCloudDiffBusy(): boolean {
  return cloudDiffStates.get(currentStateKey()).status === 'running'
}

/** 显式判断指定库是否对比忙碌（不依赖当前作用域） */
export function isCloudDiffBusyFor(libraryId: number): boolean {
  return cloudDiffStates.get(libraryId).status === 'running'
}

/** 显式判断指定库是否已取消 */
export function isCloudDiffCancelledFor(libraryId: number): boolean {
  return cloudDiffStates.get(libraryId).status === 'cancelled'
}

/** 当前库任务是否已被取消（函数形式避免 TS 对 await 前后字段的控制流窄化） */
export function isCloudDiffCancelled(): boolean {
  return cloudDiffStates.get(currentStateKey()).status === 'cancelled'
}

/** 复位当前作用域库的对比状态 */
export function resetCloudDiffState(): void {
  const key = currentStateKey()
  Object.assign(cloudDiffStates.get(key), emptyCloudDiffState(key))
}

/** 删除库时释放其状态对象 */
export function disposeCloudDiffState(libraryId: number): void {
  cloudDiffStates.clear(libraryId)
}
