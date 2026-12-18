/**
 * 扫描进度状态（按库隔离的内存状态，随服务重启清空）
 *
 * 2026-12-17 多库运行时改造：每个库一份 scanProgress，互不覆盖。
 * 业务代码仍以 `scanProgress.xxx` 读写，Proxy 会转发到当前请求/任务绑定的库；
 * 单测在无作用域时归入 0 号槽位。
 */
import { libraryPaths } from '../core/libraryRuntime.js'
import { createScopedState, currentStateKey } from '../core/scopedState.js'

/** 扫描触发来源 */
export type ScanSource = 'idle' | 'manual' | 'watcher' | 'startup' | 'switch' | 'import' | 'sync' | 'migrate'

export interface ScanProgressState {
  status: 'idle' | 'scanning' | 'done' | 'error'
  /** 本次扫描所属库（0 = 无法判定） */
  libraryId: number
  /** 本次扫描触发来源：手动 / 热监听 / 启动 / 切库 / 导入 */
  source: ScanSource
  runId: number
  totalFiles: number
  scannedFiles: number
  assetsFound: number
  /**
   * 本轮**新增**入库的资产数（DB 里原本没有这个 file_path）。
   * 用来回答「这次扫描进去了多少」——`assetsFound` 是「本轮处理了多少」（含签名未变
   * 直接跳过的老资产），两者口径不同，别混用。
   */
  assetsAdded: number
  /**
   * 本轮是否真的改动了资产数据（写入/修正资产行，或删除对账删了孤儿）。
   * 与 assetsAdded 不同：同名覆盖修正、配对修正、删除都不算新增，但照片墙需要跟着刷新。
   * 无变化快速通道恒为 false，前端据此避免切库后扫描无变化时重复清空重拉照片墙。
   */
  assetsChanged: boolean
  livePairs: number
  message: string
}

function emptyScanState(libraryId: number): ScanProgressState {
  return {
    status: 'idle',
    libraryId,
    source: 'idle',
    runId: 0,
    totalFiles: 0,
    scannedFiles: 0,
    assetsFound: 0,
    assetsAdded: 0,
    assetsChanged: false,
    livePairs: 0,
    message: '',
  }
}

const scanStates = createScopedState<ScanProgressState>(emptyScanState)

/** 当前作用域库的扫描进度（上下文感知 Proxy） */
export const scanProgress: ScanProgressState = scanStates.proxy

/** 显式读取某库的扫描状态（路由/任务跨库查询用，不依赖当前上下文） */
export function scanProgressOf(libraryId: number): ScanProgressState {
  return scanStates.get(libraryId)
}

/** 复位某库（默认当前作用域）的扫描状态，保留对象引用以兼容代理访问 */
export function resetScanState(libraryId?: number): void {
  const key = libraryId ?? currentStateKey()
  const state = scanStates.get(key)
  Object.assign(state, emptyScanState(key))
}

/**
 * 扫描链中「已排队 / 执行中」的轮次数（按库隔离）。
 *
 * 为什么不能只看 scanProgress.status：
 *   runScan 会把新一轮挂到上一轮 Promise 后面（同库串行）；在上一轮刚结束、下一轮
 *   还没被微任务调度的瞬间，status 可能还是上一轮的 done，但队列里其实还有一轮在等。
 *   删库/转移/删照片的守卫若只看 status，会误以为扫描空闲而放行，随后排队扫描在已
 *   删除的库目录上继续跑。因此把 pending 单独记账，由 jobs.ts 的扫描忙碌判定合并。
 */
const pendingScanCounts = new Map<number, number>()

function pendingKeyOf(libraryId?: number | null): number {
  const id = libraryId === undefined ? libraryPaths().libraryId : libraryId
  return id ?? 0
}

/** 增减某库排队/执行中的扫描轮次（delta 通常为 +1 / -1，结果不小于 0） */
export function markScanPending(libraryId: number | null, delta: number): void {
  const key = libraryId ?? 0
  const next = Math.max(0, (pendingScanCounts.get(key) ?? 0) + delta)
  if (next === 0) pendingScanCounts.delete(key)
  else pendingScanCounts.set(key, next)
}

/** 当前（或指定）库排队/执行中的扫描轮次数 */
export function pendingScanCountOf(libraryId?: number | null): number {
  return pendingScanCounts.get(pendingKeyOf(libraryId)) ?? 0
}

/** 删除库时释放其状态对象（连同排队扫描计数兜底清理） */
export function disposeScanState(libraryId: number): void {
  scanStates.clear(libraryId)
  pendingScanCounts.delete(libraryId)
}

/** 测试清理：复位所有扫描状态与排队计数 */
export function resetAllScanStatesForTest(): void {
  scanStates.clearAll()
  pendingScanCounts.clear()
}
