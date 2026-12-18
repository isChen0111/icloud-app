/**
 * icloudpd 同步任务状态（按库隔离的内存状态，随服务重启清空）
 *
 * 2026-12-17 多库运行时：每个库独立一份同步状态，A 库同步不会因 B 库操作被复位。
 * 业务代码仍使用 `syncState.xxx`（上下文感知 Proxy），单测无作用域时落在 0 号槽位。
 */
import { createScopedState, currentStateKey } from '../core/scopedState.js'

export interface SyncTaskState {
  /** idle=无任务 | running=执行中 | waiting_retry=等待重试 | error | cancelled | done */
  status: 'idle' | 'running' | 'waiting_retry' | 'error' | 'cancelled' | 'done'
  /** downloading=拉取/等待重试中 | finalizing=下载已结束，正在做最终全量扫描并恢复监听 */
  phase: 'idle' | 'downloading' | 'finalizing'
  /** 搬运期间是否暂停了目录监听（由每库「高级/性能」设置决定） */
  watcherPaused: boolean
  libraryId: number
  kind: 'full' | 'inc'
  message: string
  /** 已完成的下载条目数（输出行计数，近似） */
  downloaded: number
  startedAt: string | null
  finishedAt: string | null
  pid: number | null
  /** icloudpd 原始输出环形缓冲（最新在前，保留 MAX_LOG_LINES 行） */
  log: string[]
}

function emptySyncState(libraryId: number): SyncTaskState {
  return {
    status: 'idle',
    phase: 'idle',
    watcherPaused: false,
    libraryId,
    kind: 'full',
    message: '',
    downloaded: 0,
    startedAt: null,
    finishedAt: null,
    pid: null,
    log: [],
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
