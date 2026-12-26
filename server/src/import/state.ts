/**
 * 导入任务状态机（按库隔离）
 *
 * 2026-12-17 多库运行时：每个库独立维护进度、运行令牌与取消信号。
 * 同一个库仍然只允许一个导入（同库互斥是正确性约束）；不同库可以各自导入，
 * 由全局资源调度器控制并发，不会互相覆盖状态。
 *
 * ## 运行令牌与取消信号（沿用审查 C-01 修复的语义）
 *   - `runToken`：每次启动 +1；流水线持有自己的令牌，任何状态写回前校验令牌未变；
 *   - `cancelRequested`：取消只置这个布尔 + 改文案，不碰 status；终态由持有令牌的流水线写。
 * `isImportBusy()` 覆盖「已请求取消、流水线尚未收尾」过渡期。
 */
import type { ImportProgress } from './types.js'
import { createScopedState, currentStateKey } from '../core/scopedState.js'

interface ImportRuntime {
  state: ImportProgress
  runToken: number
  cancelRequested: boolean
}

function emptyImportState(libraryId: number): ImportProgress {
  return {
    status: 'idle',
    phase: 'idle',
    libraryId,
    source: 'local',
    mode: 'copy',
    message: '',
    totalFiles: 0,
    processedFiles: 0,
    skipped: 0,
    exifPatched: 0,
    exifSkipped: 0,
    exifFailed: 0,
    exifMtimeFailed: 0,
    dateFallbackCount: 0,
    exifSkippedNoMtime: 0,
    failedCount: 0,
    failures: [],
    cancelRequested: false,
    watcherCollecting: false,
    startedAt: null,
    finishedAt: null,
  }
}

const importRuntimes = createScopedState<ImportRuntime>((libraryId) => ({
  state: emptyImportState(libraryId),
  runToken: 0,
  cancelRequested: false,
}))

/** 当前作用域库的导入进度（上下文感知 Proxy） */
export const importState: ImportProgress = new Proxy({} as ImportProgress, {
  get(_t, prop) {
    return Reflect.get(importRuntimes.get(currentStateKey()).state as object, prop)
  },
  set(_t, prop, value) {
    return Reflect.set(importRuntimes.get(currentStateKey()).state as object, prop, value)
  },
  deleteProperty(_t, prop) {
    return Reflect.deleteProperty(importRuntimes.get(currentStateKey()).state as object, prop)
  },
  has(_t, prop) {
    return Reflect.has(importRuntimes.get(currentStateKey()).state as object, prop)
  },
  ownKeys() {
    return Reflect.ownKeys(importRuntimes.get(currentStateKey()).state as object)
  },
  getOwnPropertyDescriptor(_t, prop) {
    return Reflect.getOwnPropertyDescriptor(importRuntimes.get(currentStateKey()).state as object, prop)
  },
})

/** 显式取某库的导入进度（跨库查询用） */
export function importStateOf(libraryId: number): ImportProgress {
  return importRuntimes.get(libraryId).state
}

/** 复位某库（默认当前作用域）的导入状态（不动令牌，令牌由 beginImportRun 负责） */
export function resetImportState(libraryId?: number): void {
  const key = libraryId ?? currentStateKey()
  const rt = importRuntimes.get(key)
  rt.state = emptyImportState(key)
  rt.state.libraryId = key
}

/** 开启一次新的运行：令牌 +1、清掉上一次的取消请求，返回本次令牌 */
export function beginImportRun(): number {
  const rt = importRuntimes.get(currentStateKey())
  rt.runToken += 1
  rt.cancelRequested = false
  return rt.runToken
}

/** 当前令牌（流水线用它判断自己是否已被新任务接管） */
export function currentImportToken(): number {
  return importRuntimes.get(currentStateKey()).runToken
}

/** 本次运行是否已被取消（只看自己的信号，不看 status） */
export function isImportCancelRequested(): boolean {
  return importRuntimes.get(currentStateKey()).cancelRequested
}

/**
 * 请求取消当前作用域库的导入。只置信号，不改 status。
 * 扫描阶段不受理取消（此时文件已全部归置完毕，只剩 runScan 落库）。
 */
export function requestImportCancel(): boolean {
  const rt = importRuntimes.get(currentStateKey())
  if (!importBusyOf(rt.state)) return false
  if (rt.state.phase === 'scanning') return false
  if (rt.state.status === 'running' && !rt.cancelRequested) {
    rt.cancelRequested = true
    rt.state.cancelRequested = true
    rt.state.message = '正在取消…'
  }
  return true
}

function importBusyOf(state: ImportProgress): boolean {
  return state.status === 'running' || (state.status === 'cancelled' && state.finishedAt == null)
}

/** 当前库是否有一个导入任务「占据着」库（含已请求取消但尚未收尾的过渡期） */
export function isImportBusy(): boolean {
  return importBusyOf(importRuntimes.get(currentStateKey()).state)
}

/** 显式判断某库是否导入忙碌（不依赖当前作用域） */
export function isImportBusyFor(libraryId: number): boolean {
  return importBusyOf(importRuntimes.get(libraryId).state)
}

/** 对外暴露当前库的进度快照（截断失败清单，避免大目录失败项过多撑大响应体） */
export function publicImportState(): ImportProgress {
  const state = importRuntimes.get(currentStateKey()).state
  return { ...state, failures: state.failures.slice(-200) }
}

/** 删除库时释放其导入状态对象 */
export function disposeImportState(libraryId: number): void {
  importRuntimes.clear(libraryId)
}
