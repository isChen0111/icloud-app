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
import { config } from '../config.js'
import type { LibraryRow } from '../db/libraries.js'
import { touchLibrarySync, updateLibraryAuth, libraryIcloudDir } from '../db/libraries.js'
import { syncStateOf } from './state.js'
import { cookieExists, isAuthBusyForLibrary } from './auth.js'
import { isCloudDiffBusyFor } from '../clouddiff/state.js'
import { libraryPaths, libraryPathsOf, runWithLibrary, type LibraryPaths } from '../core/libraryRuntime.js'
import { taskSlots, resourceProfile } from '../core/resources.js'
import { createAdaptivePreviewScan, type AdaptivePreviewScan } from '../scanner/previewScan.js'
import { runScan } from '../scanner/index.js'
import { scanProgressOf } from '../scanner/state.js'
import { startWatcher, stopWatcher } from '../scanner/watcher.js'
import { createLogger } from '../core/logger.js'

const log = createLogger('sync')

/** 索引未完成重试：等待 60s，最多 5 次（含首次后的 4 次） */
const RETRY_WAIT_MS = 60_000
const MAX_RETRIES = 5
const INDEX_NOT_READY = /has not finished indexing/i
/** icloudpd 原始输出环形缓冲上限（行） */
const MAX_LOG_LINES = 500

interface SyncRuntime {
  lib: LibraryRow | null
  proc: ChildProcess | null
  retryTimer: NodeJS.Timeout | null
  retries: number
  /** 已占用的全局后台长任务槽位释放函数（排队等待时为 null） */
  slotRelease: (() => void) | null
  /** 任务绑定的库路径（异步回调里不依赖上下文，始终按库作用域派发扫描/恢复监听） */
  paths: LibraryPaths | null
  /** 本任务是否真的停掉了 watcher（开关关闭时不能误启/误停） */
  pausedWatcher: boolean
  /** 是否正在收尾（最终全量扫描 + 恢复监听），防止重入/重复派发 */
  finalizing: boolean
  /** 搬运期间的自适应预览扫描触发器（仅暂停 watcher 时存在） */
  preview: AdaptivePreviewScan | null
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
      retries: 0,
      slotRelease: null,
      paths: null,
      pausedWatcher: false,
      finalizing: false,
      preview: null,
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

/** 清理重试定时器（不传 id 清全部，传 id 只清对应库；导出供单测清理残留 timer） */
export function clearTimers(libraryId?: number): void {
  if (libraryId === undefined) {
    for (const rt of runtimes.values()) {
      if (rt.retryTimer) {
        clearTimeout(rt.retryTimer)
        rt.retryTimer = null
      }
    }
    return
  }
  const rt = runtimes.get(libraryId)
  if (rt?.retryTimer) {
    clearTimeout(rt.retryTimer)
    rt.retryTimer = null
  }
}

/** 重置索引重试计数（导出供单元测试隔离用例状态） */
export function resetRetries(libraryId?: number): void {
  if (libraryId === undefined) {
    for (const rt of runtimes.values()) rt.retries = 0
    return
  }
  const rt = runtimes.get(libraryId)
  if (rt) rt.retries = 0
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
  state.log = []

  const rt = runtimeOf(lib.id, lib)
  rt.retries = 0
  rt.paths = libraryPathsOf(lib)
  rt.pausedWatcher = false
  rt.finalizing = false
  rt.preview = null
  spawnOnce(rt, lib, kind)
  return { ok: true, message: '已启动' }
}

/**
 * 真正 spawn 一次下载进程（按库运行时）。
 *
 * 先申请全局后台长任务槽位（tasks.maxConcurrent）：槽位满时排队，不拒绝请求。
 * 排队期间若任务被取消 / 运行时被销毁，获得槽位后立即归还并退出，不启动进程。
 */
function spawnOnce(rt: SyncRuntime, lib: LibraryRow, kind: 'full' | 'inc'): void {
  const state = syncStateOf(lib.id)
  if (rt.proc) return
  if (taskSlots.waiting > 0 || taskSlots.running >= resourceProfile.tasks.maxConcurrent) {
    state.message = '排队等待后台任务槽位…'
  }
  void taskSlots.acquire().then((release) => {
    if (runtimes.get(lib.id) !== rt || state.status !== 'running' || rt.proc || rt.slotRelease) {
      release()
      return
    }
    rt.slotRelease = release
    state.message = kind === 'full' ? '全量拉取开始…' : '增量同步开始…'
    spawnProcess(rt, lib, kind)
  })
}

function spawnProcess(rt: SyncRuntime, lib: LibraryRow, kind: 'full' | 'inc'): void {
  const state = syncStateOf(lib.id)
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

  // 暂停目录监听：批量下载时 watcher 的 awaitWriteFinish 会反复 stat 每个文件、
  // 并把扫描压成一串重复全库扫描。暂停后改用自适应预览扫描（首屏快、后续稀）+ 结束时全量扫描。
  // 默认开启，可在「设置 → 照片库 → 高级/性能」按库关闭以保留实时监听。
  if (!rt.pausedWatcher && lib.pause_watcher_during_transfer !== 0) {
    const paths = rt.paths ?? libraryPathsOf(lib)
    rt.paths = paths
    runWithLibrary(paths, () => stopWatcher())
    rt.pausedWatcher = true
    state.watcherPaused = true
    rt.preview = createAdaptivePreviewScan({
      source: 'sync',
      everyFiles: config.importScanEveryFiles,
      minIntervalMs: config.importScanMinIntervalMs,
      isScanBusy: () => scanProgressOf(lib.id).status === 'scanning',
      dispatch: () =>
        runWithLibrary(paths, async () => {
          await runScan('sync')
        }),
      onError: (err) => log.warn('[sync] 预览扫描失败（不影响同步）:', (err as Error).message),
    })
  }

  const child = spawn(config.icloudpdExe, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  rt.proc = child
  state.pid = child.pid ?? null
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
    rt.proc = null
    releaseSyncSlot(rt)
    const message = `无法启动 icloudpd：${err.message}`
    if (rt.pausedWatcher) {
      finalizeSync(rt, lib, { status: 'error', message })
      return
    }
    const st = syncStateOf(lib.id)
    st.status = 'error'
    st.message = message
    st.finishedAt = new Date().toISOString()
  })

  child.on('exit', (code) => handleSyncExit(code, lib, child))
}

type SyncOutcome = { status: 'done' | 'error' | 'cancelled'; message: string }

/** 写入同步终态（不负责扫描/恢复监听）。仅由终态路径调用一次。 */
function applySyncOutcome(
  lib: LibraryRow,
  state: ReturnType<typeof syncStateOf>,
  outcome: SyncOutcome,
): void {
  state.status = outcome.status
  state.message = outcome.message
  state.finishedAt = new Date().toISOString()
  state.pid = null
  state.phase = 'idle'
  state.watcherPaused = false
  if (outcome.status === 'done') {
    touchLibrarySync(lib.id)
    updateLibraryAuth(lib.id, { auth_status: 'authed' })
  }
}

/**
 * 收尾（仅当本任务暂停过 watcher 时走这里）：
 * 先按库作用域做最终全量扫描（把下载/取消/异常退出前落盘的文件全部入库），
 * 再恢复 watcher，最后才写终态。期间保持 status='running' + phase='finalizing'，
 * 所以任务仍占着库、不会被新同步/导入误插队，前端也会隐藏取消按钮并展示收尾文案。
 */
function finalizeSync(rt: SyncRuntime, lib: LibraryRow, outcome: SyncOutcome): void {
  if (rt.finalizing) return
  rt.finalizing = true
  const state = syncStateOf(lib.id)
  state.phase = 'finalizing'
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
      try {
        runWithLibrary(paths, () => startWatcher())
      } catch (err) {
        log.warn('[sync] 恢复目录监听失败:', (err as Error).message)
      }
      rt.pausedWatcher = false
      rt.finalizing = false
      rt.preview = null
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
    state.status = 'done'
    state.message = '同步完成'
    state.finishedAt = new Date().toISOString()
    touchLibrarySync(lib.id)
    updateLibraryAuth(lib.id, { auth_status: 'authed' })
  } else {
    const message = `icloudpd 异常退出（code=${code}）。网络中断或会话失效时请重试（增量可续传）`
    if (rt?.pausedWatcher) {
      finalizeSync(rt, lib, { status: 'error', message })
      return
    }
    state.status = 'error'
    state.message = message
    state.finishedAt = new Date().toISOString()
  }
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
  }
  if (state.status !== 'running') return
  const text = line.trim()

  if (/downloading\s+[a-z]:[\\/]/i.test(text)) {
    state.downloaded += 1
    state.message = `已下载 ${state.downloaded} 项`
    // 暂停 watcher 时按自适应节奏做预览扫描：首屏快（少量文件+短间隔），后续逐次变稀
    rt.preview?.onProgress(state.downloaded)
  } else if (/^downloading/i.test(text)) {
    state.message = '正在下载…'
  }

  // Apple 端索引未完成：等待后自动重试（最多 5 次）
  if (INDEX_NOT_READY.test(text)) {
    if (rt.retries < MAX_RETRIES) {
      rt.retries += 1
      state.status = 'waiting_retry'
      state.message = `iCloud 索引尚未就绪（第 ${rt.retries}/${MAX_RETRIES} 次），60 秒后自动重试…`
      if (rt.proc && !rt.proc.killed) killProcess(rt)
      rt.proc = null
      clearTimers(libraryId)
      rt.retryTimer = setTimeout(() => {
        rt.retryTimer = null
        const st = syncStateOf(libraryId)
        if (st.status === 'cancelled') return
        const lib = rt.lib
        if (!lib) return
        st.status = 'running'
        st.message = `自动重试（${rt.retries}/${MAX_RETRIES}）…`
        spawnOnce(rt, lib, st.kind)
      }, RETRY_WAIT_MS)
    } else {
      const message = 'iCloud 索引长时间未就绪（已重试 5 次），请稍后再试'
      if (rt.pausedWatcher && rt.lib) {
        if (rt.proc && !rt.proc.killed) killProcess(rt)
        rt.proc = null
        finalizeSync(rt, rt.lib, { status: 'error', message })
      } else {
        state.status = 'error'
        state.message = message
        state.finishedAt = new Date().toISOString()
        if (rt.proc && !rt.proc.killed) killProcess(rt)
        rt.proc = null
      }
    }
  }

  // 会话失效（下载时偶尔直接输出）
  if (/authentication required|session.*expired|logged out|重新登录/i.test(text)) {
    updateLibraryAuth(rt.lib?.id ?? libraryId, { auth_status: 'expired' })
    const message = 'iCloud 会话已过期，请重新链接后再同步'
    if (rt.pausedWatcher && rt.lib) {
      killProcess(rt)
      finalizeSync(rt, rt.lib, { status: 'error', message })
      return
    }
    state.status = 'error'
    state.message = message
    state.finishedAt = new Date().toISOString()
    killProcess(rt)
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
    state.status = 'cancelled'
    state.message = '任务已取消'
    state.finishedAt = new Date().toISOString()
  }
}

/** 删除库时释放该库的同步运行时（先取消再清理） */
export function disposeSyncRuntime(libraryId: number): void {
  const rt = runtimes.get(libraryId)
  if (rt) {
    clearTimers(libraryId)
    killProcess(rt)
    runtimes.delete(libraryId)
  }
}

export type SyncTaskStateLike = { ok: boolean; message: string }
