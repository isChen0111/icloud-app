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
 *              --cookie-directory <库cookie目录> --set-exif-datetime
 *   增量：全量 + --until-found 20
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import { config } from '../config.js'
import type { LibraryRow } from '../db/libraries.js'
import { touchLibrarySync, updateLibraryAuth, libraryIcloudDir } from '../db/libraries.js'
import { syncStateOf, type SyncErrorKind, type SyncTaskState } from './state.js'
import { classifySyncFailure, evaluateStallProgress, isAuthFailureLine } from './syncFailure.js'
import { cookieExists, isAuthBusyForLibrary } from './auth.js'
import { isCloudDiffBusyFor } from '../clouddiff/state.js'
import { libraryPaths, libraryPathsOf, runWithLibrary, type LibraryPaths } from '../core/libraryRuntime.js'
import { taskSlots, resourceProfile } from '../core/resources.js'
import { runIncrementalRegister, runScan } from '../scanner/index.js'
import { createRegistrationPump, type RegistrationPump } from '../scanner/registrationPump.js'
import { startWatcher, stopWatcher } from '../scanner/watcher.js'
import { createLogger } from '../core/logger.js'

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
  /** 本任务是否已进入搬运期（watcher 已切到落位采集模式，结束时必须先收尾扫描再恢复普通监听） */
  pausedWatcher: boolean
  /** 是否正在收尾（最终全量扫描 + 恢复监听），防止重入/重复派发 */
  finalizing: boolean
  /** 落位路径的增量登记投递泵（watcher 采集模式把稳定文件交给它；收尾前 flush） */
  registration: RegistrationPump | null
  /** 无进展看门狗定时器 */
  stallTimer: NodeJS.Timeout | null
  /** 最近一次输出或当前下载文件增长的本地时间戳 */
  lastActivityAt: number
  /** 当前正在下载的文件路径（解析自 Downloading 行，用于看门狗判断文件是否还在增长） */
  activeDownloadPath: string | null
  /** 上一次看门狗检查观察到的当前下载文件大小 */
  lastObservedFileSize: number | null
  /** 本次尝试的输出尾部（分类只分析本次尝试） */
  attemptLines: string[]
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
      pausedWatcher: false,
      finalizing: false,
      registration: null,
      stallTimer: null,
      lastActivityAt: 0,
      activeDownloadPath: null,
      lastObservedFileSize: null,
      attemptLines: [],
    }
    runtimes.set(libraryId, rt)
  } else if (lib) {
    rt.lib = lib
  }
  return rt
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
    rt.activeDownloadPath = null
    rt.lastObservedFileSize = null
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

/** 杀进程树（PyInstaller exe 有真实子进程，仅 kill 父进程会残留下载进程） */
function killProcess(rt: SyncRuntime): void {
  clearStallTimer(rt)
  const proc = rt.proc
  if (proc && !proc.killed) {
    const pid = proc.pid
    try {
      // 同步等待 taskkill 完成：确保旧进程树彻底退出后再允许新任务启动
      spawnSync('taskkill', ['/F', '/T', '/PID', String(pid)], { windowsHide: true, stdio: 'ignore' })
    } catch {
      try {
        proc.kill()
      } catch {
        // 已退出
      }
    }
  }
  rt.proc = null
  releaseSyncSlot(rt)
}

/**
 * 看门狗周期检查（导出供单测注入时间）。
 *
 * 只有进程还活着、没有新输出、下载计数没增长，且当前下载文件大小也没变化达到阈值，
 * 才判定僵死；触发后先杀本地进程树，再按瞬时网络中断进入自动重试。
 */
export function checkSyncStall(libraryId: number = currentId(), now: number = Date.now()): boolean {
  const rt = runtimes.get(libraryId)
  const state = syncStateOf(libraryId)
  if (!rt || !rt.proc || state.status !== 'running' || state.phase !== 'downloading') return false

  let currentFileSize: number | null = null
  if (rt.activeDownloadPath) {
    try {
      currentFileSize = fs.statSync(rt.activeDownloadPath).size
    } catch {
      currentFileSize = null
    }
  }
  const result = evaluateStallProgress({
    now,
    lastActivityAt: rt.lastActivityAt,
    timeoutMs: config.syncStallTimeoutMs,
    lastObservedFileSize: rt.lastObservedFileSize,
    currentFileSize,
  })
  rt.lastActivityAt = result.activityAt
  rt.lastObservedFileSize = result.observedFileSize
  if (!result.stalled) return false

  log.warn(
    `[sync] 看门狗：库 ${libraryId} 超过 ${Math.round(config.syncStallTimeoutMs / 1000)} 秒无进展，终止本地 icloudpd 并按网络中断重试`,
  )
  const lib = rt.lib
  killProcess(rt)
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
  // 云端对齐检查与同步共用该库 cookie 目录，两个 icloudpd 并发会互相覆盖 session token
  if (isCloudDiffBusyFor(lib.id)) {
    return { ok: false, message: '云端对齐检查执行中，请等待完成或取消后再同步' }
  }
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

  // 复位该库状态
  state.status = 'running'
  state.phase = 'downloading'
  state.watcherPaused = false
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
  clearTimers(lib.id)
  rt.indexRetries = 0
  rt.networkRetries = 0
  rt.paths = libraryPathsOf(lib)
  rt.pausedWatcher = false
  rt.finalizing = false
  rt.registration?.dispose()
  rt.registration = null
  rt.lastActivityAt = Date.now()
  rt.activeDownloadPath = null
  rt.lastObservedFileSize = null
  rt.attemptLines = []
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

function spawnProcess(rt: SyncRuntime, lib: LibraryRow, kind: 'full' | 'inc'): void {
  const state = syncStateOf(lib.id)
  // 每次尝试重置输出尾部与进度观察点：分类只分析本次尝试
  rt.attemptLines = []
  rt.activeDownloadPath = null
  rt.lastObservedFileSize = null
  rt.lastActivityAt = Date.now()
  state.retryAt = null
  const args = [
    '--username',
    lib.account!,
    '--directory',
    libraryIcloudDir(lib.library_root),
    '--domain',
    'cn',
    '--cookie-directory',
    lib.cookie_dir,
    '--set-exif-datetime',
  ]
  if (kind === 'inc') args.push('--until-found', String(Math.max(1, lib.until_found || 20)))
  if (lib.recent_limit > 0) args.push('--recent', String(lib.recent_limit))

  // 搬运期间 watcher 切到落位采集模式（不再提供用户开关）：
  // 不派发整库扫描，只把写完稳定的媒体文件路径交给投递泵，按事件驱动增量登记
  // （ADR-0014）；结束时仍做一次完整 runScan 做删除对账/配对兜底，再恢复普通监听。
  if (!rt.pausedWatcher) {
    const paths = rt.paths ?? libraryPathsOf(lib)
    rt.paths = paths
    const pump = createRegistrationPump(
      (batch) =>
        runWithLibrary(paths, async () => {
          await runIncrementalRegister('sync', batch)
        }),
      {
        onError: (err) =>
          log.warn('[sync] 增量登记失败（不影响同步，收尾全量扫描兜底）:', (err as Error).message),
      },
    )
    rt.registration = pump
    runWithLibrary(paths, () => startWatcher(paths, { onSettledFiles: (absPaths) => pump.push(absPaths) }))
    rt.pausedWatcher = true
    state.watcherPaused = true
  }

  const child = spawn(config.icloudpdExe, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  rt.proc = child
  state.pid = child.pid ?? null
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
  child.stdout.on('data', onData)
  child.stderr.on('data', onData)

  child.on('error', (err) => {
    // 归属校验：已被取消/被新任务取代的旧进程，它的 error 不得改写状态
    if (rt.proc !== child) return
    clearStallTimer(rt)
    rt.proc = null
    releaseSyncSlot(rt)
    const message = `无法启动 icloudpd：${err.message}。请检查后点击「继续拉取」重试`
    clearRetryFields(syncStateOf(lib.id))
    if (rt.pausedWatcher) {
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

/** 写入同步终态（不负责扫描/恢复监听）。仅由终态路径调用一次。 */
function applySyncOutcome(lib: LibraryRow | null, state: SyncTaskState, outcome: SyncOutcome): void {
  state.status = outcome.status
  state.message = outcome.message
  state.finishedAt = new Date().toISOString()
  state.pid = null
  state.phase = 'idle'
  state.watcherPaused = false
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
  if (rt.pausedWatcher) {
    finalizeSync(rt, lib, { status: 'error', message, errorKind: 'network' })
    return
  }
  applySyncOutcome(lib, state, { status: 'error', message, errorKind: 'network' })
}

/**
 * 收尾（仅当本任务进入过搬运期时走这里）：
 * 先停落位采集 watcher 并把投递泵里剩余路径登记完，再按库作用域做最终全量扫描
 * （删除对账、实况配对兜底、漏事件兜底），然后恢复普通 watcher，最后才写终态。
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
      // 先停采集 watcher，再把已落稳但还没投递的路径登记完，最后排完整扫描兜底
      stopWatcher()
      const pump = rt.registration
      if (pump) {
        await pump.flush()
        pump.dispose()
        rt.registration = null
      }
      await runScan('sync')
    } catch (err) {
      log.warn('[sync] 收尾全量扫描失败:', (err as Error).message)
    }
  })
    .catch((err: unknown) => {
      log.warn('[sync] 收尾失败:', (err as Error).message)
    })
    .finally(() => {
      // 已被销毁（删库）时不要恢复监听，也不要写状态
      if (runtimes.get(lib.id) !== rt) return
      rt.registration?.dispose()
      rt.registration = null
      try {
        runWithLibrary(paths, () => startWatcher())
      } catch (err) {
        log.warn('[sync] 恢复目录监听失败:', (err as Error).message)
      }
      rt.pausedWatcher = false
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
    if (rt?.pausedWatcher) {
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
    if (rt?.pausedWatcher) {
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
  if (rt?.pausedWatcher) {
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
  }
  if (state.status !== 'running' || state.phase === 'finalizing') return
  rt.lastActivityAt = Date.now()
  const text = line.trim()

  if (/downloading\s+[a-z]:[\\/]/i.test(text)) {
    state.downloaded += 1
    state.message = `已下载 ${state.downloaded} 项`
    // 解析当前下载文件路径，供看门狗在长时间无新日志时判断文件大小是否还在增长
    const m = text.match(/^Downloading\s+(.+)$/i)
    if (m) {
      let candidate = m[1].trim()
      if (/^["'].*["']$/.test(candidate)) candidate = candidate.slice(1, -1)
      candidate = candidate.replace(/(?:\.\.\.|…)\s*$/, '')
      if (/^[a-z]:[\\/]/i.test(candidate)) {
        rt.activeDownloadPath = candidate
        rt.lastObservedFileSize = null
      }
    }
    rt.lastActivityAt = Date.now()
  } else if (/^downloading/i.test(text)) {
    state.message = '正在下载…'
  }

  // Apple 端索引未完成：等待后自动重试（最多 5 次）
  if (INDEX_NOT_READY.test(text)) {
    if (rt.indexRetries < MAX_RETRIES) {
      rt.indexRetries += 1
      state.status = 'waiting_retry'
      state.message = `iCloud 索引尚未就绪（第 ${rt.indexRetries}/${MAX_RETRIES} 次），将自动重试…`
      state.errorKind = null
      state.retryAttempt = rt.indexRetries
      state.retryMax = MAX_RETRIES
      state.retryAt = new Date(Date.now() + RETRY_WAIT_MS).toISOString()
      if (rt.proc && !rt.proc.killed) killProcess(rt)
      rt.proc = null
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
      clearTimers(libraryId)
      clearRetryFields(state)
      const message = `iCloud 索引长时间未就绪（已重试 ${MAX_RETRIES} 次），请稍后点击「继续拉取」`
      if (rt.pausedWatcher && rt.lib) {
        if (rt.proc && !rt.proc.killed) killProcess(rt)
        rt.proc = null
        finalizeSync(rt, rt.lib, { status: 'error', message, errorKind: 'unknown' })
      } else {
        if (rt.proc && !rt.proc.killed) killProcess(rt)
        rt.proc = null
        applySyncOutcome(rt.lib, state, { status: 'error', message, errorKind: 'unknown' })
      }
    }
    return
  }

  // 会话失效（下载时偶尔直接输出）
  if (isAuthFailureLine(text)) {
    updateLibraryAuth(rt.lib?.id ?? libraryId, { auth_status: 'expired' })
    clearTimers(libraryId)
    clearRetryFields(state)
    const message = AUTH_EXPIRED_MESSAGE
    if (rt.pausedWatcher && rt.lib) {
      killProcess(rt)
      finalizeSync(rt, rt.lib, { status: 'error', message, errorKind: 'auth' })
      return
    }
    killProcess(rt)
    applySyncOutcome(rt.lib, state, { status: 'error', message, errorKind: 'auth' })
  }
}

/** 取消当前（或指定）库的同步任务；只影响该库运行时 */
export function cancelSync(libraryId?: number): void {
  const id = libraryId ?? currentId()
  const rt = runtimes.get(id)
  const state = syncStateOf(id)
  if (rt?.finalizing) return
  if (rt && rt.pausedWatcher && rt.lib && (state.status === 'running' || state.status === 'waiting_retry')) {
    clearTimers(id)
    killProcess(rt)
    // 暂停过 watcher：不直接落 cancelled，先做收尾扫描并恢复监听，再写取消终态
    finalizeSync(rt, rt.lib, { status: 'cancelled', message: '任务已取消' })
    return
  }
  if (rt) {
    clearTimers(id)
    killProcess(rt)
  }
  if (state.status === 'running' || state.status === 'waiting_retry') {
    applySyncOutcome(rt?.lib ?? null, state, { status: 'cancelled', message: '任务已取消' })
  }
}

/** 删除库时释放该库的同步运行时（先取消再清理） */
export function disposeSyncRuntime(libraryId: number): void {
  const rt = runtimes.get(libraryId)
  if (rt) {
    clearTimers(libraryId)
    killProcess(rt)
    rt.registration?.dispose()
    rt.registration = null
    runtimes.delete(libraryId)
  }
}

export type SyncTaskStateLike = { ok: boolean; message: string }
