/**
 * icloudpd 下载任务（全量 / 增量）——按库独立运行时
 *
 * 2026-12-17 多库运行时改造：
 *   - 每个库一份同步运行时（子进程句柄、重试定时器、重试计数、状态对象），
 *     不同库可以各自同步（共用硬件由调度器约束），互不覆盖状态；
 *   - 同一个库内部仍然互斥：已有同步/等待重试时拒绝本库重复发起（正确性约束）；
 *   - 取消、退出回调都按 `lib.id` 精确操作对应运行时，不存在全局 currentLibRef。
 *
 * 命令形态保持不变（默认 download 模式，Copy 不删云端）：
 *   全量：<exe> --username <账号> --directory <库根>/icloud --domain cn
 *              --cookie-directory <库cookie目录>
 *   增量：全量 + --until-found 20
 *
 * 2026-12-28 起不传 --set-exif-datetime：下载保持云端原片字节不变，缺日期 JPEG 不补写，
 * 由目录/mtime 兜底；导入目录仍按导入链路规则补写 JPEG EXIF。
 */
import type { ChildProcess } from 'node:child_process'
import { spawnIcloudpd } from './spawnIcloudpd.js'
import { config } from '../config.js'
import type { LibraryRow } from '../db/libraries.js'
import { getLibraryById, touchLibrarySync, updateLibraryAuth, libraryIcloudDir } from '../db/libraries.js'
import { disposeSyncState, syncStateOf, type SyncErrorKind, type SyncTaskState } from './state.js'
import { classifySyncFailure, evaluateStallProgress, isAuthFailureLine } from './syncFailure.js'
import { scanDownloadParts } from './downloadActivity.js'
import { interpretSyncLine } from './progress.js'
import { isListingIncompleteLine } from './listingCheck.js'
import { cookieExists, isAuthBusyForLibrary } from './auth.js'
import {
  cleanupResidualProcessesForLibrary,
  clearSyncProcessRecord,
  clearSyncRuntimeRecord,
  recordSyncProcessStarted,
  terminateProcessSubtree,
} from './syncProcessGuard.js'
import { libraryPaths, libraryPathsOf, runWithLibrary, type LibraryPaths } from '../core/libraryRuntime.js'
import { taskSlots, resourceProfile } from '../core/resources.js'
import {
  runLibraryScan,
  startLibraryWatch,
  startSettledRegistration,
  type SettledRegistrationSession,
} from '../scanner/facade.js'
import { createLogger } from '../core/logger.js'
import {
  acquireLibraryOperation,
  operationConflictMessage,
  type LibraryOperationLease,
} from '../core/libraryOperationLease.js'

const log = createLogger('sync')

/** 索引未完成重试：等待 60s，最多 5 次（含首次后的 4 次） */
const RETRY_WAIT_MS = 60_000
const MAX_RETRIES = 5
const INDEX_NOT_READY = /has not finished indexing/i

/** 瞬时网络错误自动重试：2 次，每次间隔 30s（重试统一用全量补漏） */
const NETWORK_RETRY_DELAYS_MS = [30_000, 30_000] as const
const NETWORK_MAX_RETRIES = NETWORK_RETRY_DELAYS_MS.length

const AUTH_EXPIRED_MESSAGE = 'iCloud 会话已过期，请重新链接后再点击「继续拉取」'

/** icloudpd 原始输出环形缓冲上限（行） */
const MAX_LOG_LINES = 500
/** 每次尝试保留的输出尾部行数（退出时分类用，避免旧尝试日志污染） */
const MAX_ATTEMPT_LINES = 60

/** 中断/失败终态统一文案：所有恢复入口都叫「继续拉取」（内部实际用全量补漏） */
function interruptedMessage(detail: string, downloaded: number): string {
  return `下载中断：${detail}。已下载 ${downloaded} 项并已保存，请稍后点击「继续拉取」补齐缺失文件`
}

/** icloudpd 报告列表条数与云端总数不一致（1.37.0+ 退出码仍为 0）时的终态文案 */
function listingIncompleteMessage(downloaded: number): string {
  return `云端列表不完整（icloudpd 报告云端数量与列表条数不一致），可能有项目未下载。已下载 ${downloaded} 项并已保存，请稍后点击「继续拉取」补齐缺失文件`
}

function clearRetryFields(state: SyncTaskState): void {
  state.retryAttempt = 0
  state.retryMax = 0
  state.retryAt = null
}

interface SyncRuntime {
  lib: LibraryRow | null
  proc: ChildProcess | null
  retryTimer: NodeJS.Timeout | null
  /** 索引未就绪重试计数 */
  indexRetries: number
  /** 瞬时网络错误自动重试计数（含已开始的自动重试次数） */
  networkRetries: number
  /** 已占用的全局后台长任务槽位释放函数（排队等待时为 null） */
  slotRelease: (() => void) | null
  /** 任务绑定的库路径（异步回调里不依赖上下文，始终按库作用域派发扫描/恢复监听） */
  paths: LibraryPaths | null
  /** 本任务是否已进入搬运期（watcher 已切到落位采集模式；收尾时先原地切回普通监听再扫描） */
  watcherCollecting: boolean
  /** 是否正在收尾（最终全量扫描 + 恢复监听），防止重入/重复派发 */
  finalizing: boolean
  /** 搬运期的落位采集会话（监听切采集 + 增量登记泵；收尾 finish 统一切回监听/登记/扫描） */
  collection: SettledRegistrationSession | null
  /** 无进展看门狗定时器 */
  stallTimer: NodeJS.Timeout | null
  /** 最近一次输出或下载文件写入的本地时间戳 */
  lastActivityAt: number
  /** 本次尝试已核对到的本地已有文件数（仅用于界面阶段文案） */
  skippedExisting: number
  /** 本次尝试的输出尾部（分类只分析本次尝试） */
  attemptLines: string[]
  /** 本次尝试中 icloudpd 报告云端列表不完整的告警行（1.37.0+ 可能仍退出 0） */
  listingIncompleteLine: string | null
  /** 本库操作租约（与导入/迁移/云端对齐互斥；进入终态 / 销毁运行时释放） */
  lease: LibraryOperationLease | null
}

/** libraryId → 同步运行时。测试无库作用域时可用 0 号槽位直接驱动状态机 */
const runtimes = new Map<number, SyncRuntime>()

function runtimeOf(libraryId: number, lib?: LibraryRow): SyncRuntime {
  let rt = runtimes.get(libraryId)
  if (!rt) {
    rt = {
      lib: lib ?? null,
      proc: null,
      retryTimer: null,
      indexRetries: 0,
      networkRetries: 0,
      slotRelease: null,
      paths: null,
      watcherCollecting: false,
      finalizing: false,
      collection: null,
      stallTimer: null,
      lastActivityAt: 0,
      skippedExisting: 0,
      attemptLines: [],
      listingIncompleteLine: null,
      lease: null,
    }
    runtimes.set(libraryId, rt)
  } else if (lib) {
    rt.lib = lib
  }
  return rt
}

function releaseSyncLease(rt: SyncRuntime | undefined | null): void {
  if (!rt?.lease) return
  rt.lease.release()
  rt.lease = null
}

function releaseSyncSlot(rt: SyncRuntime): void {
  const release = rt.slotRelease
  rt.slotRelease = null
  if (release) release()
}

/** 当前上下文的库 id（作用域必须已绑定；作用域内 libraryId=null 时归 0，供单测槽位使用） */
function currentId(): number {
  return libraryPaths().libraryId ?? 0
}

function clearRetryTimer(rt: SyncRuntime): void {
  if (rt.retryTimer) {
    clearTimeout(rt.retryTimer)
    rt.retryTimer = null
  }
}

function clearStallTimer(rt: SyncRuntime): void {
  if (rt.stallTimer) {
    clearInterval(rt.stallTimer)
    rt.stallTimer = null
  }
}

/** 清理重试/看门狗定时器（不传 id 清全部，传 id 只清对应库；导出供单测清理残留 timer） */
export function clearTimers(libraryId?: number): void {
  if (libraryId === undefined) {
    for (const rt of runtimes.values()) {
      clearRetryTimer(rt)
      clearStallTimer(rt)
    }
    return
  }
  const rt = runtimes.get(libraryId)
  if (rt) {
    clearRetryTimer(rt)
    clearStallTimer(rt)
  }
}

/** 重置自动重试计数（导出供单元测试隔离用例状态） */
export function resetRetries(libraryId?: number): void {
  const resetOne = (rt: SyncRuntime): void => {
    rt.indexRetries = 0
    rt.networkRetries = 0
    // 单测不经过 spawnProcess，手动清掉本次尝试尾部，模拟真实任务的干净起点
    rt.attemptLines = []
    rt.listingIncompleteLine = null
    rt.skippedExisting = 0
  }
  if (libraryId === undefined) {
    for (const rt of runtimes.values()) resetOne(rt)
    return
  }
  const rt = runtimes.get(libraryId)
  if (rt) resetOne(rt)
}

function isBusyState(libraryId: number): boolean {
  const st = syncStateOf(libraryId)
  return st.status === 'running' || st.status === 'waiting_retry'
}

/** 当前（或指定）库是否有同步任务在跑/在等重试 */
export function isSyncBusy(libraryId?: number): boolean {
  if (libraryId !== undefined) return isBusyState(libraryId)
  const scoped = libraryPaths().libraryId
  if (scoped !== null) return isBusyState(scoped)
  // 当前作用域未关联库（libraryId=null，单测槽位）：任意库忙碌或默认槽位忙碌都算
  if (isBusyState(0)) return true
  for (const id of runtimes.keys()) {
    if (isBusyState(id)) return true
  }
  return false
}

/**
 * 终止进程树并复查确认（PyInstaller exe 有真实子进程，只 kill 父进程会残留）。
 *
 * 返回 false 时：绝不清理登记/释放槽位/改终态，进程句柄与记录原样保留，
 * 由调用方保持 busy 并提示用户重试取消（或手动结束进程）。
 */
function killProcess(rt: SyncRuntime): boolean {
  clearStallTimer(rt)
  const proc = rt.proc
  const pid = proc?.pid
  if (proc && pid != null) {
    const result = terminateProcessSubtree(pid, { library: rt.lib })
    if (!result.ok) {
      const state = syncStateOf(rt.lib?.id ?? currentId())
      const reason = result.message || `终止下载进程失败（PID ${pid} 仍在运行）`
      state.message = `${reason}。请重试取消，或手动结束该进程后再试`
      log.error(`[sync] 库 ${rt.lib?.id ?? currentId()} ${reason}`)
      return false
    }
    if (rt.lib) clearSyncProcessRecord(rt.lib.id, pid)
  }
  rt.proc = null
  releaseSyncSlot(rt)
  return true
}

/**
 * 看门狗周期检查（导出供单测注入时间）。
 *
 * 判定依据只有两类真实进展：
 *   1. icloudpd 有新日志输出；
 *   2. 下载目录里的 `.part` 临时文件最近有写入（按 mtime 判断，不猜日志里的截断路径）。
 * 两者都超过阈值没有更新，才判定僵死；触发后先杀本地进程树，再按瞬时网络中断自动重试。
 */
export function checkSyncStall(libraryId: number = currentId(), now: number = Date.now()): boolean {
  const rt = runtimes.get(libraryId)
  const state = syncStateOf(libraryId)
  if (!rt || !rt.proc || state.status !== 'running' || state.phase !== 'downloading') return false

  const downloadActivityAt = rt.lib
    ? scanDownloadParts(libraryIcloudDir(rt.lib.library_root)).newestMtimeMs
    : null
  const result = evaluateStallProgress({
    now,
    lastActivityAt: rt.lastActivityAt,
    timeoutMs: config.syncStallTimeoutMs,
    downloadActivityAt,
  })
  rt.lastActivityAt = result.activityAt
  if (!result.stalled) return false

  log.warn(
    `[sync] 看门狗：库 ${libraryId} 超过 ${Math.round(config.syncStallTimeoutMs / 1000)} 秒无日志输出、下载目录也没有临时文件写入，终止本地 icloudpd 并按网络中断重试`,
  )
  const lib = rt.lib
  if (!killProcess(rt)) return true
  if (!lib) {
    applySyncOutcome(null, state, {
      status: 'error',
      message: interruptedMessage('长时间无进展', state.downloaded),
      errorKind: 'network',
    })
    return true
  }
  handleNetworkInterruption(rt, lib, { reason: 'watchdog' })
  return true
}

function startStallWatch(rt: SyncRuntime, lib: LibraryRow): void {
  clearStallTimer(rt)
  const timeout = config.syncStallTimeoutMs
  if (!Number.isFinite(timeout) || timeout <= 0) return
  // 检查频率不超过 30 秒，也随较小的测试/自定义阈值缩短
  const checkEvery = Math.min(30_000, Math.max(50, Math.floor(timeout / 4)))
  rt.stallTimer = setInterval(() => {
    checkSyncStall(lib.id)
  }, checkEvery)
  rt.stallTimer.unref?.()
}

/**
 * 启动同步任务。前置条件：该库已认证（account 非空且 cookie 有效）。
 * 同一个库只允许一个同步任务；不同库互不拒绝，各自独立运行。
 */
export function startSync(lib: LibraryRow, kind: 'full' | 'inc'): SyncTaskStateLike {
  const state = syncStateOf(lib.id)
  if (isBusyState(lib.id)) {
    return { ok: false, message: '已有同步任务在执行中，请等待或取消' }
  }
  // 云端对齐检查与同步共用该库 cookie 目录：路由层先由 assertCanStart('sync') 给出
  // 同文案的提前拒绝；直接调用本函数时由下方同库操作租约（clouddiff 持有）原子兜底。
  if (isAuthBusyForLibrary(lib.id)) {
    return { ok: false, message: '正在登录 iCloud，请先完成或取消登录后再同步' }
  }
  if (!lib.account || lib.auth_status !== 'authed') {
    return {
      ok: false,
      message:
        lib.auth_status === 'expired'
          ? '该库的 iCloud 链接已过期，请重新登录后再同步'
          : '该库尚未完成 iCloud 链接，请先在设置中心登录后再同步',
    }
  }
  if (!cookieExists(lib.cookie_dir)) {
    updateLibraryAuth(lib.id, { auth_status: 'expired' })
    return { ok: false, message: 'cookie 文件缺失（可能被清理或迁移过），请重新登录 iCloud 后再同步' }
  }
  // 同库其他操作（导入含上传、迁移、云端对齐）与本任务互斥：领域层原子抢占租约，占不到立即拒绝
  const acquired = acquireLibraryOperation(lib.id, 'sync')
  if (!acquired.ok) {
    return { ok: false, message: operationConflictMessage('sync', acquired.heldBy) }
  }

  // 启动前先按进程表对账：同一库若还有上次残留/孤儿进程，先终止并复查确认；清不掉就拒绝启动，
  // 绝不能叠加出第二个写同一目录的 icloudpd（历史事故就是这么发生的）。
  const residual = cleanupResidualProcessesForLibrary(lib)
  if (!residual.ok) {
    acquired.lease.release()
    log.warn(`[sync] 库 ${lib.id} 启动前清理残留进程失败，拒绝启动：${residual.message}`)
    return { ok: false, message: residual.message }
  }

  // 复位该库状态
  state.status = 'running'
  state.phase = 'downloading'
  state.watcherCollecting = false
  state.libraryId = lib.id
  state.kind = kind
  state.message = kind === 'full' ? '全量拉取开始…' : '增量同步开始…'
  state.downloaded = 0
  state.startedAt = new Date().toISOString()
  state.finishedAt = null
  state.pid = null
  state.errorKind = null
  clearRetryFields(state)
  state.log = []

  const rt = runtimeOf(lib.id, lib)
  releaseSyncLease(rt)
  rt.lease = acquired.lease
  clearTimers(lib.id)
  rt.indexRetries = 0
  rt.networkRetries = 0
  rt.paths = libraryPathsOf(lib)
  rt.watcherCollecting = false
  rt.finalizing = false
  rt.collection?.dispose()
  rt.collection = null
  rt.lastActivityAt = Date.now()
  rt.skippedExisting = 0
  rt.attemptLines = []
  rt.listingIncompleteLine = null
  // 新一轮同步开始：清掉可能残留的 interrupted 登记，随后 spawn 成功再写入 running
  clearSyncRuntimeRecord(lib.id)
  spawnOnce(rt, lib, kind)
  return { ok: true, message: '已启动' }
}

/**
 * 真正 spawn 一次下载进程（按库运行时）。
 *
 * 先申请全局后台长任务槽位（tasks.maxConcurrent）：槽位满时排队，不拒绝请求。
 * 排队期间若任务被取消 / 运行时被销毁，获得槽位后立即归还并退出，不启动进程。
 */
function spawnOnce(rt: SyncRuntime, lib: LibraryRow, kind: 'full' | 'inc', startMessage?: string): void {
  const state = syncStateOf(lib.id)
  if (rt.proc) return
  if (taskSlots.waiting > 0 || taskSlots.running >= taskSlots.limit) {
    state.message = '排队等待后台任务槽位…'
  }
  void taskSlots.acquire().then((release) => {
    if (runtimes.get(lib.id) !== rt || state.status !== 'running' || rt.proc || rt.slotRelease) {
      release()
      return
    }
    rt.slotRelease = release
    state.message = startMessage ?? (kind === 'full' ? '全量拉取开始…' : '增量同步开始…')
    spawnProcess(rt, lib, kind)
  })
}

/**
 * 构造 icloudpd 下载参数（导出供单测锁定：不传 --set-exif-datetime）。
 *
 * iCloud 目录保持云端原片字节不变：补写 EXIF 会改变本地大小，导致后续云端删除清单
 * 与云端记录大小对不上，也会被上游误判为未下载而重下副本。缺日期 JPEG 交给目录/mtime 兜底。
 */
export function buildSyncArgs(lib: LibraryRow, kind: 'full' | 'inc'): string[] {
  const args = [
    '--username',
    lib.account!,
    '--directory',
    libraryIcloudDir(lib.library_root),
    '--domain',
    'cn',
    '--cookie-directory',
    lib.cookie_dir,
  ]
  if (kind === 'inc') args.push('--until-found', String(Math.max(1, lib.until_found || 20)))
  if (lib.recent_limit > 0) args.push('--recent', String(lib.recent_limit))
  return args
}

function spawnProcess(rt: SyncRuntime, lib: LibraryRow, kind: 'full' | 'inc'): void {
  const state = syncStateOf(lib.id)
  // 每次尝试重置输出尾部与进度计数：分类只分析本次尝试，阶段提示从本次尝试重新累计
  rt.attemptLines = []
  rt.listingIncompleteLine = null
  rt.skippedExisting = 0
  rt.lastActivityAt = Date.now()
  state.retryAt = null
  const args = buildSyncArgs(lib, kind)

  // 搬运期间 watcher 原地切到落位采集模式（保持监听常驻、不重建底层句柄）：
  // 不派发整库扫描，只把写完稳定的媒体文件路径交给投递泵，按事件驱动增量登记（ADR-0014）；
  // 结束时先在收尾阶段切回普通监听，再做一次完整 runScan 兜底，全程没有监听盲窗口。
  if (!rt.watcherCollecting) {
    const paths = rt.paths ?? libraryPathsOf(lib)
    rt.paths = paths
    rt.collection = startSettledRegistration(paths, 'sync', {
      onError: (err) =>
        log.warn('[sync] 增量登记失败（不影响同步，收尾全量扫描兜底）:', (err as Error).message),
    })
    rt.watcherCollecting = true
    state.watcherCollecting = true
  }

  const child = spawnIcloudpd(args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  rt.proc = child
  state.pid = child.pid ?? null
  if (child.pid != null) recordSyncProcessStarted(lib, child.pid, kind)
  startStallWatch(rt, lib)
  let buffer = ''

  const onData = (chunk: Buffer): void => {
    buffer += chunk.toString('utf8')
    const lines = buffer.split(/\r?\n/)
    buffer = lines.pop() ?? ''
    for (const line of lines) {
      handleLine(line, lib.id)
    }
  }
  child.stdout?.on('data', onData)
  child.stderr?.on('data', onData)

  child.on('error', (err) => {
    // 归属校验：已被取消/被新任务取代的旧进程，它的 error 不得改写状态
    if (rt.proc !== child) return
    clearStallTimer(rt)
    if (child.pid != null) clearSyncProcessRecord(lib.id, child.pid)
    rt.proc = null
    releaseSyncSlot(rt)
    const message = `无法启动 icloudpd：${err.message}。请检查后点击「继续拉取」重试`
    clearRetryFields(syncStateOf(lib.id))
    if (rt.watcherCollecting) {
      finalizeSync(rt, lib, { status: 'error', message, errorKind: 'unknown' })
      return
    }
    applySyncOutcome(lib, syncStateOf(lib.id), { status: 'error', message, errorKind: 'unknown' })
  })

  child.on('exit', (code) => handleSyncExit(code, lib, child))
}

type SyncOutcome = {
  status: 'done' | 'error' | 'cancelled'
  message: string
  errorKind?: SyncErrorKind | null
}

/** 写入同步终态（不负责扫描/恢复监听）。仅由终态路径调用一次；终态同时释放同库搬运租约。 */
function applySyncOutcome(lib: LibraryRow | null, state: SyncTaskState, outcome: SyncOutcome): void {
  const libraryId = lib?.id ?? (state.libraryId > 0 ? state.libraryId : null)
  if (libraryId !== null) releaseSyncLease(runtimes.get(libraryId))
  state.status = outcome.status
  state.message = outcome.message
  state.finishedAt = new Date().toISOString()
  state.pid = null
  state.phase = 'idle'
  state.watcherCollecting = false
  state.errorKind = outcome.status === 'error' ? (outcome.errorKind ?? 'unknown') : null
  clearRetryFields(state)
  if (outcome.status === 'done' && lib) {
    touchLibrarySync(lib.id)
    updateLibraryAuth(lib.id, { auth_status: 'authed' })
  }
}

/**
 * 瞬时网络错误/看门狗触发后的统一处理：
 * - 还有重试额度：进入 waiting_retry，30s / 1m 后自动重试，重试一律用全量补漏；
 * - 额度耗尽：收尾扫描（暂停过 watcher 时）并置 error，提示点击「继续拉取」。
 */
function handleNetworkInterruption(
  rt: SyncRuntime,
  lib: LibraryRow,
  opts: { reason: 'exit'; exitCode: number | null } | { reason: 'watchdog' },
): void {
  const state = syncStateOf(lib.id)
  const label = opts.reason === 'watchdog' ? '长时间无进展' : '网络异常'
  const attemptIndex = rt.networkRetries
  if (attemptIndex < NETWORK_MAX_RETRIES) {
    const attempt = attemptIndex + 1
    const delay = NETWORK_RETRY_DELAYS_MS[attemptIndex]
    rt.networkRetries = attempt
    clearRetryTimer(rt)
    clearStallTimer(rt)
    state.status = 'waiting_retry'
    state.phase = 'downloading'
    // 中断后的重试/恢复统一用全量（跳过本地已存在文件），避免增量 --until-found 提前停止留缺口
    state.kind = 'full'
    state.message = `下载中断：${label}，将自动重试（第 ${attempt}/${NETWORK_MAX_RETRIES} 次）… 已下载 ${state.downloaded} 项`
    state.pid = null
    state.errorKind = null
    state.retryAttempt = attempt
    state.retryMax = NETWORK_MAX_RETRIES
    state.retryAt = new Date(Date.now() + delay).toISOString()
    rt.retryTimer = setTimeout(() => {
      rt.retryTimer = null
      if (runtimes.get(lib.id) !== rt) return
      const st = syncStateOf(lib.id)
      if (st.status !== 'waiting_retry') return
      st.status = 'running'
      st.phase = 'downloading'
      st.kind = 'full'
      st.errorKind = null
      clearRetryFields(st)
      const retryMessage = `下载中断：${label}，正在自动重试（第 ${attempt}/${NETWORK_MAX_RETRIES} 次）… 已下载 ${st.downloaded} 项`
      log.info(
        `[sync] 库 ${lib.id} ${label}，开始第 ${attempt}/${NETWORK_MAX_RETRIES} 次自动重试（全量补漏）`,
      )
      spawnOnce(rt, lib, 'full', retryMessage)
    }, delay)
    return
  }

  const detail =
    opts.reason === 'watchdog'
      ? `${label}（已自动重试 ${NETWORK_MAX_RETRIES} 次）`
      : `${label}（已自动重试 ${NETWORK_MAX_RETRIES} 次${opts.exitCode != null ? `，code=${opts.exitCode}` : ''}）`
  const message = interruptedMessage(detail, state.downloaded)
  if (rt.watcherCollecting) {
    finalizeSync(rt, lib, { status: 'error', message, errorKind: 'network' })
    return
  }
  applySyncOutcome(lib, state, { status: 'error', message, errorKind: 'network' })
}

/**
 * 收尾（仅当本任务进入过搬运期时走这里）：
 * 监听常驻不关闭：先把 watcher 从落位采集模式原地切回普通监听（底层句柄/代数不变），
 * 再把投递泵里剩余路径登记完，然后按库作用域做最终全量扫描（删除对账、实况配对兜底、
 * 漏事件兜底）。扫描期间新写入由普通 watcher 累积为 dirty，扫描结束后自动补扫一轮。
 * 期间保持 status='running' + phase='finalizing'，所以任务仍占着库、不会被新同步/导入误插队。
 */
function finalizeSync(rt: SyncRuntime, lib: LibraryRow, outcome: SyncOutcome): void {
  if (rt.finalizing) return
  rt.finalizing = true
  clearRetryTimer(rt)
  clearStallTimer(rt)
  const state = syncStateOf(lib.id)
  // 从 waiting_retry 直接取消/耗尽时也统一成 running + finalizing，保证收尾期间仍占库
  state.status = 'running'
  state.phase = 'finalizing'
  state.errorKind = null
  clearRetryFields(state)
  state.message =
    outcome.status === 'cancelled'
      ? '已取消，正在整理已下载的照片…'
      : outcome.status === 'error'
        ? `${outcome.message}；正在整理已下载的照片…`
        : '正在整理已下载的照片…'
  rt.proc = null
  releaseSyncSlot(rt)
  const paths = rt.paths ?? libraryPathsOf(lib)
  void runWithLibrary(paths, async () => {
    try {
      // 采集会话的 finish 负责固定顺序：先原地切回普通监听，再 flush 增量登记，最后收尾扫描
      const collection = rt.collection
      if (collection) {
        await collection.finish('sync')
      } else {
        startLibraryWatch(paths)
        await runLibraryScan(paths, 'sync')
      }
    } catch (err) {
      log.warn('[sync] 收尾全量扫描失败:', (err as Error).message)
    }
  })
    .catch((err: unknown) => {
      log.warn('[sync] 收尾失败:', (err as Error).message)
    })
    .finally(() => {
      // 已被销毁（删库）时不要写状态（disposeSyncRuntime 已释放租约并关闭监听）
      if (runtimes.get(lib.id) !== rt) return
      rt.collection?.dispose()
      rt.collection = null
      rt.watcherCollecting = false
      rt.finalizing = false
      applySyncOutcome(lib, state, outcome)
    })
}

/**
 * 子进程退出后的终态处理（按 lib.id 精确操作对应库状态）。
 * - cancelled：用户取消，不覆盖状态；
 * - waiting_retry：重试定时器已接管，不覆盖；
 * - error：终态（会话失效/重试耗尽已给出具体文案并结束任务），进程随后退出不得覆盖。
 */
export function handleSyncExit(code: number | null, lib: LibraryRow, child?: ChildProcess): void {
  const rt = runtimes.get(lib.id)
  if (child && rt?.proc !== child) return
  // 进程已退出：按本次 PID 清 running 登记；旧进程迟到的 exit 已在上面被归属校验拦住
  if (child) clearSyncProcessRecord(lib.id, child.pid ?? null)
  if (rt) {
    clearStallTimer(rt)
    rt.proc = null
    releaseSyncSlot(rt)
  }
  const state = syncStateOf(lib.id)
  if (rt?.finalizing) return
  if (state.status === 'cancelled') return
  if (state.status === 'waiting_retry') return
  if (state.status === 'error') return
  if (code === 0) {
    // icloudpd 1.37.0+ 遇到列表数量不一致只告警并退出 0；不能把漏项的清单当成同步完成
    if (rt?.listingIncompleteLine) {
      const message = listingIncompleteMessage(state.downloaded)
      if (rt.watcherCollecting) {
        finalizeSync(rt, lib, { status: 'error', message, errorKind: 'unknown' })
        return
      }
      applySyncOutcome(lib, state, { status: 'error', message, errorKind: 'unknown' })
      return
    }
    if (rt?.watcherCollecting) {
      finalizeSync(rt, lib, { status: 'done', message: '同步完成' })
      return
    }
    applySyncOutcome(lib, state, { status: 'done', message: '同步完成' })
    return
  }

  const failureKind = classifySyncFailure(rt?.attemptLines ?? [])
  if (failureKind === 'auth') {
    updateLibraryAuth(lib.id, { auth_status: 'expired' })
    const message = AUTH_EXPIRED_MESSAGE
    if (rt?.watcherCollecting) {
      finalizeSync(rt, lib, { status: 'error', message, errorKind: 'auth' })
      return
    }
    applySyncOutcome(lib, state, { status: 'error', message, errorKind: 'auth' })
    return
  }

  // code=null 通常是进程被外部信号终止，也按瞬时中断尝试自动恢复
  const kind: SyncErrorKind = failureKind === 'network' || code === null ? 'network' : 'unknown'
  if (kind === 'network' && rt) {
    handleNetworkInterruption(rt, lib, { reason: 'exit', exitCode: code })
    return
  }

  const message = interruptedMessage(`icloudpd 异常退出（code=${code}）`, state.downloaded)
  if (rt?.watcherCollecting) {
    finalizeSync(rt, lib, { status: 'error', message, errorKind: 'unknown' })
    return
  }
  applySyncOutcome(lib, state, { status: 'error', message, errorKind: 'unknown' })
}

/** 单行输出处理：原始行记入日志缓冲 / 进度计数 / 索引未完成重试（导出供单元测试） */
export function handleLine(line: string, libraryId: number = currentId()): void {
  const state = syncStateOf(libraryId)
  const rt = runtimeOf(libraryId)
  const raw = line.replace(/\r/g, '').trim()
  if (raw) {
    state.log.push(raw)
    if (state.log.length > MAX_LOG_LINES) {
      state.log.splice(0, state.log.length - MAX_LOG_LINES)
    }
    rt.attemptLines.push(raw)
    if (rt.attemptLines.length > MAX_ATTEMPT_LINES) {
      rt.attemptLines.splice(0, rt.attemptLines.length - MAX_ATTEMPT_LINES)
    }
    if (isListingIncompleteLine(raw)) {
      rt.listingIncompleteLine = raw
    }
  }
  if (state.status !== 'running' || state.phase === 'finalizing') return
  rt.lastActivityAt = Date.now()
  const text = raw

  // 展示层阶段文案与「已下载」计数：日志解析失败只影响提示，不参与看门狗/调度判断
  const progress = interpretSyncLine(text, rt)
  if (progress) {
    if (progress.completed) {
      state.downloaded += 1
      state.message = `已下载 ${state.downloaded} 项`
    } else if (progress.message) {
      state.message = progress.message
    }
  }

  // Apple 端索引未完成：等待后自动重试（最多 5 次）
  if (INDEX_NOT_READY.test(text)) {
    if (rt.indexRetries < MAX_RETRIES) {
      if (!killProcess(rt)) return
      rt.indexRetries += 1
      state.status = 'waiting_retry'
      state.message = `iCloud 索引尚未就绪（第 ${rt.indexRetries}/${MAX_RETRIES} 次），将自动重试…`
      state.errorKind = null
      state.retryAttempt = rt.indexRetries
      state.retryMax = MAX_RETRIES
      state.retryAt = new Date(Date.now() + RETRY_WAIT_MS).toISOString()
      clearTimers(libraryId)
      rt.retryTimer = setTimeout(() => {
        rt.retryTimer = null
        if (runtimes.get(libraryId) !== rt) return
        const st = syncStateOf(libraryId)
        if (st.status !== 'waiting_retry') return
        const lib = rt.lib
        if (!lib) return
        st.status = 'running'
        st.phase = 'downloading'
        st.errorKind = null
        clearRetryFields(st)
        st.message = `自动重试（${rt.indexRetries}/${MAX_RETRIES}）…`
        spawnOnce(rt, lib, st.kind)
      }, RETRY_WAIT_MS)
    } else {
      if (!killProcess(rt)) return
      clearTimers(libraryId)
      clearRetryFields(state)
      const message = `iCloud 索引长时间未就绪（已重试 ${MAX_RETRIES} 次），请稍后点击「继续拉取」`
      if (rt.watcherCollecting && rt.lib) {
        finalizeSync(rt, rt.lib, { status: 'error', message, errorKind: 'unknown' })
      } else {
        applySyncOutcome(rt.lib, state, { status: 'error', message, errorKind: 'unknown' })
      }
    }
    return
  }

  // 会话失效（下载时偶尔直接输出）
  if (isAuthFailureLine(text)) {
    if (!killProcess(rt)) return
    updateLibraryAuth(rt.lib?.id ?? libraryId, { auth_status: 'expired' })
    clearTimers(libraryId)
    clearRetryFields(state)
    const message = AUTH_EXPIRED_MESSAGE
    if (rt.watcherCollecting && rt.lib) {
      finalizeSync(rt, rt.lib, { status: 'error', message, errorKind: 'auth' })
      return
    }
    applySyncOutcome(rt.lib, state, { status: 'error', message, errorKind: 'auth' })
  }
}

/** 取消当前（或指定）库的同步任务；只影响该库运行时 */
export function cancelSync(libraryId?: number): void {
  const id = libraryId ?? currentId()
  const rt = runtimes.get(id)
  const state = syncStateOf(id)
  if (rt?.finalizing) return

  if (!rt) {
    // 无内存运行时但状态是 running：只可能是上次同步清理失败恢复出来的阻断态；
    // 取消即重试一次库级进程清理，清干净才清登记并落 cancelled，清不掉保持 busy/残留记录。
    if (state.status === 'running') {
      // 0 号槽位是单测直接改状态的占位符，没有持久库记录，直接按旧路径落终态。
      const lib = state.libraryId > 0 ? getLibraryById(state.libraryId) : null
      if (lib) {
        const cleanup = cleanupResidualProcessesForLibrary(lib)
        if (!cleanup.ok) {
          state.message = `清理上次同步进程失败：${cleanup.message}。请点击「取消同步」重试清理`
          log.error(`[sync] 库 ${state.libraryId} 取消时残留进程清理失败：${cleanup.message}`)
          return
        }
        clearSyncRuntimeRecord(state.libraryId)
      }
      applySyncOutcome(lib, state, { status: 'cancelled', message: '任务已取消' })
      return
    }
    if (state.status === 'waiting_retry') {
      applySyncOutcome(null, state, { status: 'cancelled', message: '任务已取消' })
    }
    return
  }

  if (rt.watcherCollecting && rt.lib && (state.status === 'running' || state.status === 'waiting_retry')) {
    clearTimers(id)
    if (!killProcess(rt)) return
    // 采集模式下 watcher 常驻：不直接落 cancelled，先做收尾扫描并切回普通监听，再写取消终态
    finalizeSync(rt, rt.lib, { status: 'cancelled', message: '任务已取消' })
    return
  }
  if (rt) {
    clearTimers(id)
    if (!killProcess(rt)) return
  }
  if (state.status === 'running' || state.status === 'waiting_retry') {
    applySyncOutcome(rt?.lib ?? null, state, { status: 'cancelled', message: '任务已取消' })
  }
}

/** 删除库时释放该库的同步运行时与同步状态（对外统一清理入口）；返回 false 表示进程未终止需中止删库 */
export function disposeSyncLibrary(libraryId: number): boolean {
  if (!disposeSyncRuntime(libraryId)) return false
  disposeSyncState(libraryId)
  return true
}

/** 删除库时释放该库的同步运行时（先终止并复查进程树，确认失败则保留运行时/登记与租约） */
export function disposeSyncRuntime(libraryId: number): boolean {
  const rt = runtimes.get(libraryId)
  if (rt) {
    clearTimers(libraryId)
    if (!killProcess(rt)) {
      log.error(`[sync] 库 ${libraryId} 同步进程未终止，跳过销毁同步运行时`)
      return false
    }
    rt.collection?.dispose()
    rt.collection = null
    releaseSyncLease(rt)
    runtimes.delete(libraryId)
  }
  clearSyncRuntimeRecord(libraryId)
  return true
}

export type SyncTaskStateLike = { ok: boolean; message: string }
