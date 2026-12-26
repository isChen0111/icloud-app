/**
 * icloudpd 同步任务状态（按库隔离的内存状态，随服务重启清空）
 *
 * 2026-12-17 多库运行时：每个库独立一份同步状态，A 库同步不会因 B 库操作被复位。
 * 业务代码仍使用 `syncState.xxx`（上下文感知 Proxy），单测无作用域时落在 0 号槽位。
 */
import { createScopedState, currentStateKey } from '../core/scopedState.js'

export type SyncErrorKind = 'network' | 'auth' | 'unknown'

export interface SyncTaskState {
  /** idle=无任务 | running=执行中 | waiting_retry=等待重试 | error | cancelled | done */
  status: 'idle' | 'running' | 'waiting_retry' | 'error' | 'cancelled' | 'done'
  /** downloading=拉取/等待重试中 | finalizing=下载已结束，正在做最终全量扫描并恢复监听 */
  phase: 'idle' | 'downloading' | 'finalizing'
  /** 搬运期间 watcher 是否已原地切到落位采集模式（只做增量登记，不派发整库扫描） */
  watcherCollecting: boolean
  libraryId: number
  kind: 'full' | 'inc'
  message: string
  /** 已完成的下载条目数（输出行计数，近似） */
  downloaded: number
  startedAt: string | null
  finishedAt: string | null
  pid: number | null
  /** 最近一次失败的分类（仅 error 终态有意义） */
  errorKind: SyncErrorKind | null
  /** 等待第几次自动重试（1 起；0 = 不在等待重试） */
  retryAttempt: number
  /** 本轮等待序列的最大自动重试次数（0 = 无） */
  retryMax: number
  /** 下一次自动重试的时间点（ISO；前端据此倒计时） */
  retryAt: string | null
  /** icloudpd 原始输出环形缓冲（最新在前，保留 MAX_LOG_LINES 行） */
  log: string[]
}

function emptySyncState(libraryId: number): SyncTaskState {
  return {
    status: 'idle',
    phase: 'idle',
    watcherCollecting: false,
    libraryId,
    kind: 'full',
    message: '',
    downloaded: 0,
    startedAt: null,
    finishedAt: null,
    pid: null,
    errorKind: null,
    retryAttempt: 0,
    retryMax: 0,
    retryAt: null,
    log: [],
  }
}

/** 状态对外形态（不含 pid/log 等内部字段）；sync 路由与 stats 共用，避免两处字段分叉 */
export function publicSyncState(state: SyncTaskState) {
  return {
    status: state.status,
    phase: state.phase,
    watcherCollecting: state.watcherCollecting,
    libraryId: state.libraryId,
    kind: state.kind,
    message: state.message,
    downloaded: state.downloaded,
    startedAt: state.startedAt,
    finishedAt: state.finishedAt,
    errorKind: state.errorKind,
    retryAttempt: state.retryAttempt,
    retryMax: state.retryMax,
    retryAt: state.retryAt,
  }
}

const syncStates = createScopedState<SyncTaskState>(emptySyncState)

/** 当前作用域库的同步状态（上下文感知 Proxy） */
export const syncState: SyncTaskState = syncStates.proxy

/** 显式取某库的同步状态（跨库查询/清理用） */
export function syncStateOf(libraryId: number): SyncTaskState {
  return syncStates.get(libraryId)
}

/** 复位某库（默认当前作用域）的同步状态 */
export function resetSyncState(libraryId?: number): void {
  const key = libraryId ?? currentStateKey()
  Object.assign(syncStates.get(key), emptySyncState(key))
}

/** 删除库时释放其状态对象 */
export function disposeSyncState(libraryId: number): void {
  syncStates.clear(libraryId)
}
