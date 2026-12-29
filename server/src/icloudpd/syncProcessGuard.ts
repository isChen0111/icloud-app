/**
 * 同步 / 认证 / 云端对齐 / 云端删除的 icloudpd 子进程防孤儿保护（第二层：应用层进程表对账）。
 *
 * 第一层是 spawnIcloudpd 的 Windows Job Object 启动器（父 Node 死亡时内核自动杀掉整棵进程树）；
 * 这一层负责兜底：历史遗留进程、异常配置、其他平台，以及让界面能看见清理失败而不是假装已停止。
 *
 * 事实源是操作系统当前进程表（core/processTree），不再是 meta.db 里的单行 PID 登记：
 *   1. 运行登记只用来给界面恢复「上次同步被中断」提示，写失败也不影响对账；
 *   2. 启动清扫：从进程表找所有「本应用 + 本库路径」的 icloudpd / job-runner，
 *      只终止已经失去活父进程的孤儿（或属于当前进程的残留），不误杀另一个正在运行的后端实例；
 *   3. 终止后必须重新列举确认进程确实消失；确认失败就保留 running 记录与残留 PID，
 *      不把库标成 interrupted，也不显示「已停止」；
 *   4. 启动同步前、取消残留状态、删库前都做同库清理，清不掉就阻断后续危险操作。
 *
 * 路径匹配严格解析 `--directory` / `--cookie-directory` 后做规范化全路径比较，
 * 不用子串 includes（避免 lib1 误匹配 lib10、带空格/中文/引号路径误判）。
 */
import { getLibraryById, libraryIcloudDir, listLibraries, type LibraryRow } from '../db/libraries.js'
import {
  clearSyncRuntimeIfPidMatches,
  deleteSyncRuntime,
  getSyncRuntime,
  listRunningSyncRuntimes,
  markSyncRuntimeInterrupted,
  upsertInterruptedSyncRuntime,
  upsertRunningSyncRuntime,
} from '../db/syncRuntime.js'
import { dataRoot } from '../core/dataRoot.js'
import {
  killProcessTreeDefault,
  listProcessesDefault,
  sleepSyncDefault,
  type ProcessInfo,
  type ProcessListResult,
} from '../core/processTree.js'
import { createLogger } from '../core/logger.js'
import { syncStateOf } from './state.js'

const log = createLogger('sync-guard')

export const SYNC_INTERRUPTED_MESSAGE = '上次同步被异常中断，后台下载已停止，请点击「继续拉取」补齐缺失文件'

/** 杀进程后复查：最多尝试 3 轮，每轮间隔 200ms（杀树/句柄回收需要一点时间） */
const KILL_VERIFY_ATTEMPTS = 3
const KILL_VERIFY_DELAY_MS = 200

/** 父子进程创建时间差容忍度：父进程比子进程晚这么多以上，说明是 PID 复用而不是真父子 */
const PARENT_REUSE_TOLERANCE_MS = 1000

/** 本进程当前登记在跑的同步子进程：libraryId → pid（用于 exit 钩子与旧 exit 防误清） */
const activeRecordedPids = new Map<number, number>()

export interface ProcessCleanupDeps {
  listProcesses?: () => ProcessListResult
  killProcessTree?: (pid: number) => boolean
  sleep?: (ms: number) => void
}

interface ResolvedDeps {
  listProcesses: () => ProcessListResult
  killProcessTree: (pid: number) => boolean
  sleep: (ms: number) => void
}

let testDefaultDepsOverride: ProcessCleanupDeps | null = null

/** 测试隔离：注入所有未显式传 deps 的清理调用（startSync / hydrate / cancel / dispose 等） */
export function setSyncProcessGuardDefaultDepsForTest(deps: ProcessCleanupDeps | null): void {
  testDefaultDepsOverride = deps
}

function resolveDeps(deps: ProcessCleanupDeps = {}): ResolvedDeps {
  const merged = { ...(testDefaultDepsOverride ?? {}), ...deps }
  return {
    listProcesses: merged.listProcesses ?? listProcessesDefault,
    killProcessTree: merged.killProcessTree ?? ((pid) => killProcessTreeDefault(pid).ok),
    sleep: merged.sleep ?? sleepSyncDefault,
  }
}

export interface ProcessCleanupResult {
  ok: boolean
  killedPids: number[]
  remainingPids: number[]
  message: string
  /** 检测到另一个仍存活的后台实例正在使用该库（不抢占、不误杀） */
  blockedByOtherInstance?: boolean
}

export interface SyncRecoveryResult {
  ok: boolean
  /** 确认终止并复查消失的遗留进程（根）PID */
  killedPids: number[]
  /** 清理成功、已标为 interrupted（等待首次激活恢复界面）的库 id */
  interruptedLibraryIds: number[]
  /** 未能确认终止的残留进程 PID */
  remainingPids: number[]
  /** 清理失败原因（同时已写日志） */
  errors: string[]
  /** 因另一个活跃实例占用而保持原登记不动的库 id */
  blockedLibraryIds?: number[]
}

/* ============================== 命令行解析与归属匹配 ============================== */

export interface ParsedIcloudpdCommand {
  isIcloudpd: boolean
  directory: string | null
  cookieDirectory: string | null
  untilFound: boolean
}

/** 按 Windows 命令行规则拆参数（支持双引号包裹带空格/中文路径与 `\"` 转义） */
export function tokenizeWindowsCommandLine(line: string): string[] {
  const args: string[] = []
  let cur = ''
  let inQuotes = false
  let hasContent = false
  let backslashes = 0

  const push = (): void => {
    if (hasContent || cur.length > 0) args.push(cur)
    cur = ''
    hasContent = false
  }

  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!
    if (ch === '\\') {
      backslashes += 1
      continue
    }
    if (ch === '"') {
      cur += '\\'.repeat(backslashes >> 1)
      if (backslashes % 2 === 1) {
        cur += '"'
        hasContent = true
      } else {
        inQuotes = !inQuotes
        hasContent = true
      }
      backslashes = 0
      continue
    }
    if (backslashes > 0) {
      cur += '\\'.repeat(backslashes)
      backslashes = 0
    }
    if (!inQuotes && /\s/.test(ch)) {
      push()
      continue
    }
    cur += ch
    hasContent = true
  }
  if (backslashes > 0) cur += '\\'.repeat(backslashes)
  push()
  return args
}

/** 路径归一化：统一斜杠、去重复斜杠、去尾部斜杠、小写（Windows 比较口径） */
export function normalizePathForCompare(input: string): string {
  let s = input.trim()
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) s = s.slice(1, -1)
  s = s.replace(/\\/g, '/').replace(/\/+/g, '/').toLowerCase()
  if (s.length > 1) s = s.replace(/\/+$/, '')
  return s
}

function pathEquals(a: string, b: string): boolean {
  return normalizePathForCompare(a) === normalizePathForCompare(b)
}

function baseNameLower(value: string): string {
  const normalized = normalizePathForCompare(value)
  const idx = normalized.lastIndexOf('/')
  return idx >= 0 ? normalized.slice(idx + 1) : normalized
}

function normalizeOptionToken(token: string): string {
  return token.trim().replace(/^"|"$/g, '').toLowerCase()
}

/** 解析 icloudpd 命令行：识别自身进程 + 关键路径参数（runner 与真实 icloudpd 都适用） */
export function parseIcloudpdCommand(
  commandLine: string | null,
  processName?: string | null,
): ParsedIcloudpdCommand {
  const empty: ParsedIcloudpdCommand = {
    isIcloudpd: false,
    directory: null,
    cookieDirectory: null,
    untilFound: false,
  }
  if (!commandLine) {
    return {
      ...empty,
      isIcloudpd: processName ? baseNameLower(processName).includes('icloudpd') : false,
    }
  }
  const tokens = tokenizeWindowsCommandLine(commandLine)
  const firstBase = baseNameLower(tokens[0] ?? '')
  const nameBase = processName ? baseNameLower(processName) : ''
  const isIcloudpd = firstBase.includes('icloudpd') || nameBase.includes('icloudpd')
  if (!isIcloudpd) return empty

  let directory: string | null = null
  let cookieDirectory: string | null = null
  let untilFound = false
  for (let i = 1; i < tokens.length; i++) {
    const raw = tokens[i]!
    const lower = raw.toLowerCase()
    if (lower === '--directory') {
      if (i + 1 < tokens.length) directory = tokens[i + 1]!
      i += 1
      continue
    }
    if (lower.startsWith('--directory=')) {
      directory = raw.slice('--directory='.length)
      continue
    }
    if (lower === '--cookie-directory') {
      if (i + 1 < tokens.length) cookieDirectory = tokens[i + 1]!
      i += 1
      continue
    }
    if (lower.startsWith('--cookie-directory=')) {
      cookieDirectory = raw.slice('--cookie-directory='.length)
      continue
    }
    if (lower === '--until-found' || lower.startsWith('--until-found=')) untilFound = true
  }
  return { isIcloudpd, directory, cookieDirectory, untilFound }
}

/** 进程是否属于本应用的 icloudpd 家族（真实 icloudpd 或 Job Object 守护启动器） */
export function isIcloudpdProcess(
  proc: Pick<ProcessInfo, 'name' | 'executablePath' | 'commandLine'>,
): boolean {
  if (baseNameLower(proc.name || proc.executablePath || '').includes('icloudpd')) return true
  return parseIcloudpdCommand(proc.commandLine, null).isIcloudpd
}

/** 进程命令行是否确实是本应用针对该库 icloud 目录的 icloudpd */
export function matchesSyncProcessCommandLine(commandLine: string | null, icloudDir: string): boolean {
  const parsed = parseIcloudpdCommand(commandLine, null)
  return parsed.isIcloudpd && parsed.directory !== null && pathEquals(parsed.directory, icloudDir)
}

function parsedMatchesLibrary(parsed: ParsedIcloudpdCommand, lib: LibraryRow): boolean {
  if (!parsed.isIcloudpd) return false
  if (parsed.directory && pathEquals(parsed.directory, libraryIcloudDir(lib.library_root))) return true
  if (parsed.cookieDirectory && pathEquals(parsed.cookieDirectory, lib.cookie_dir)) return true
  return false
}

function processMatchesLibrary(proc: ProcessInfo, lib: LibraryRow): boolean {
  const parsed = parseIcloudpdCommand(proc.commandLine, proc.name || proc.executablePath)
  return parsedMatchesLibrary(parsed, lib)
}

/** 未注册库（已删库目录残留）按数据根下的 lib<id> 结构反推库 id */
function inferLibraryIdFromParsed(parsed: ParsedIcloudpdCommand): number | null {
  const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  if (parsed.directory) {
    const dir = normalizePathForCompare(parsed.directory)
    const photoBase = normalizePathForCompare(dataRoot.photoLibDir)
    const m = dir.match(new RegExp(`^${escape(photoBase)}/lib(\\d+)/icloud$`))
    if (m) return Number(m[1])
  }
  if (parsed.cookieDirectory) {
    const cookie = normalizePathForCompare(parsed.cookieDirectory)
    const cacheBase = normalizePathForCompare(dataRoot.cacheDir)
    const m = cookie.match(new RegExp(`^${escape(cacheBase)}/lib(\\d+)/cookies$`))
    if (m) return Number(m[1])
  }
  return null
}

interface OwnedEntry {
  proc: ProcessInfo
  parsed: ParsedIcloudpdCommand
  libraryId: number
  /** 该进程是否以 `--directory <本库>/icloud` 方式运行（同步下载，而不是仅共用 cookie 的认证/对齐/删除） */
  isSyncDirectory: boolean
}

function collectOwnedEntries(processes: ProcessInfo[], libs: LibraryRow[]): OwnedEntry[] {
  const out: OwnedEntry[] = []
  for (const proc of processes) {
    if (!isIcloudpdProcess(proc)) continue
    const parsed = parseIcloudpdCommand(proc.commandLine, proc.name || proc.executablePath)
    if (!parsed.isIcloudpd) continue
    let matched: LibraryRow | null = null
    for (const lib of libs) {
      if (parsedMatchesLibrary(parsed, lib)) {
        matched = lib
        break
      }
    }
    if (matched) {
      out.push({
        proc,
        parsed,
        libraryId: matched.id,
        isSyncDirectory:
          parsed.directory !== null && pathEquals(parsed.directory, libraryIcloudDir(matched.library_root)),
      })
      continue
    }
    const inferredId = inferLibraryIdFromParsed(parsed)
    if (inferredId !== null) {
      out.push({
        proc,
        parsed,
        libraryId: inferredId,
        isSyncDirectory: parsed.directory !== null,
      })
    }
  }
  return out
}

/* ============================== 进程树归属与孤儿判定 ============================== */

function isParentNewerThanChild(child: ProcessInfo, parent: ProcessInfo): boolean {
  if (child.createdAtMs == null || parent.createdAtMs == null) return false
  return parent.createdAtMs > child.createdAtMs + PARENT_REUSE_TOLERANCE_MS
}

/** 进程是否已失去活的父进程（或父 PID 被复用）：沿父链走到一个存活且非 owned 的父进程才算有主 */
function isOrphaned(proc: ProcessInfo, byPid: Map<number, ProcessInfo>, ownedPids: Set<number>): boolean {
  let cur = proc
  const seen = new Set<number>([cur.pid])
  while (true) {
    const ppid = cur.parentPid
    if (ppid == null || ppid <= 0) return true
    const parent = byPid.get(ppid)
    if (!parent) return true
    if (isParentNewerThanChild(cur, parent)) return true
    if (!ownedPids.has(ppid)) return false
    if (seen.has(ppid)) return true
    seen.add(ppid)
    cur = parent
  }
}

/** 进程的父链是否挂在当前后端 Node 进程之下（本实例自己启动的进程） */
function belongsToCurrentProcess(proc: ProcessInfo, byPid: Map<number, ProcessInfo>): boolean {
  let cur = proc
  const seen = new Set<number>([cur.pid])
  while (true) {
    if (cur.pid === process.pid) return true
    const ppid = cur.parentPid
    if (ppid == null || ppid <= 0) return false
    if (ppid === process.pid) return true
    const parent = byPid.get(ppid)
    if (!parent) return false
    if (isParentNewerThanChild(cur, parent)) return false
    if (seen.has(ppid)) return false
    seen.add(ppid)
    cur = parent
  }
}

function topOwnedRoot(
  proc: ProcessInfo,
  byPid: Map<number, ProcessInfo>,
  ownedPids: Set<number>,
): ProcessInfo {
  let cur = proc
  const seen = new Set<number>([cur.pid])
  while (cur.parentPid != null) {
    const parent = byPid.get(cur.parentPid)
    if (!parent || !ownedPids.has(parent.pid)) break
    if (isParentNewerThanChild(cur, parent)) break
    if (seen.has(parent.pid)) break
    seen.add(parent.pid)
    cur = parent
  }
  return cur
}

interface TargetEntry {
  proc: ProcessInfo
  entry: OwnedEntry
  reason: 'orphan' | 'current'
}

function computeTargets(
  entries: OwnedEntry[],
  byPid: Map<number, ProcessInfo>,
): { targets: TargetEntry[]; otherActive: TargetEntry[] } {
  const ownedPids = new Set(entries.map((e) => e.proc.pid))
  const entryByPid = new Map(entries.map((e) => [e.proc.pid, e]))
  const targetMap = new Map<number, TargetEntry>()
  const otherMap = new Map<number, TargetEntry>()

  for (const entry of entries) {
    const proc = entry.proc
    if (isOrphaned(proc, byPid, ownedPids)) {
      const root = topOwnedRoot(proc, byPid, ownedPids)
      const rootEntry = entryByPid.get(root.pid) ?? entry
      if (!targetMap.has(root.pid)) {
        targetMap.set(root.pid, { proc: root, entry: rootEntry, reason: 'orphan' })
      }
    } else if (belongsToCurrentProcess(proc, byPid)) {
      const root = topOwnedRoot(proc, byPid, ownedPids)
      const rootEntry = entryByPid.get(root.pid) ?? entry
      if (!targetMap.has(root.pid)) {
        targetMap.set(root.pid, { proc: root, entry: rootEntry, reason: 'current' })
      }
    } else {
      const root = topOwnedRoot(proc, byPid, ownedPids)
      const rootEntry = entryByPid.get(root.pid) ?? entry
      if (!otherMap.has(root.pid)) {
        otherMap.set(root.pid, { proc: root, entry: rootEntry, reason: 'orphan' })
      }
    }
  }
  return { targets: [...targetMap.values()], otherActive: [...otherMap.values()] }
}

function sameProcessIdentity(a: ProcessInfo | null | undefined, b: ProcessInfo): boolean {
  if (!a || a.pid !== b.pid) return false
  if (a.createdAtMs != null && b.createdAtMs != null) return a.createdAtMs === b.createdAtMs
  return true
}

interface KillVerifyOutcome {
  killedPids: number[]
  pending: ProcessInfo[]
  finalProcesses: ProcessInfo[] | null
  finalListOk: boolean
  listError?: string
}

/** 终止给定根进程并多轮复查：只有重新列举确认身份消失才算成功 */
function killAndVerify(initialTargets: ProcessInfo[], deps: ResolvedDeps): KillVerifyOutcome {
  let pending = [...initialTargets]
  let finalProcesses: ProcessInfo[] | null = null
  let finalListOk = false
  let listError: string | undefined

  for (let attempt = 0; attempt < KILL_VERIFY_ATTEMPTS; attempt++) {
    if (attempt > 0) deps.sleep(KILL_VERIFY_DELAY_MS)
    for (const target of pending) {
      try {
        deps.killProcessTree(target.pid)
      } catch {
        // 终止命令异常仍以复查结果为准
      }
    }
    const res = deps.listProcesses()
    if (!res.ok) {
      listError = res.error ?? '读取进程表失败'
      finalListOk = false
      continue
    }
    finalProcesses = res.processes
    finalListOk = true
    const byPid = new Map(res.processes.map((p) => [p.pid, p]))
    pending = pending.filter((t) => sameProcessIdentity(byPid.get(t.pid), t))
    if (pending.length === 0) break
  }

  const pendingPids = new Set(pending.map((p) => p.pid))
  const killedPids = finalListOk
    ? initialTargets.filter((t) => !pendingPids.has(t.pid)).map((t) => t.pid)
    : []
  return {
    killedPids,
    pending,
    finalProcesses: finalListOk && finalProcesses !== null ? finalProcesses : null,
    finalListOk,
    listError,
  }
}

function uniquePids(pids: number[]): number[] {
  return [...new Set(pids)]
}

/* ============================== 库级残余清理 ============================== */

/**
 * 清理某库的残留 icloudpd 进程（同步/认证/云端对齐/云端删除一视同仁）。
 *
 * - 目标：本库路径精确匹配的孤儿进程，以及挂在当前进程下的遗留进程；
 * - 若发现挂在「另一个存活的后端实例」下的同库进程：不终止，返回 blockedByOtherInstance；
 * - 终止后重新列举确认；清不掉就 ok:false 并带 remainingPids/message，调用方必须阻断后续动作。
 */
export function cleanupResidualProcessesForLibrary(
  lib: LibraryRow,
  deps: ProcessCleanupDeps = {},
): ProcessCleanupResult {
  const resolved = resolveDeps(deps)
  const initial = resolved.listProcesses()
  if (!initial.ok) {
    const message = `无法读取系统进程列表（${initial.error ?? '未知错误'}），无法确认后台下载进程是否已停止；请重启后端或手动结束后再试`
    return { ok: false, killedPids: [], remainingPids: [], message }
  }

  const entries = collectOwnedEntries(initial.processes, [lib]).filter((e) => e.libraryId === lib.id)
  const byPid = new Map(initial.processes.map((p) => [p.pid, p]))
  const ctx = computeTargets(entries, byPid)
  let finalProcesses = initial.processes
  const killedPids: number[] = []

  if (ctx.targets.length > 0) {
    const outcome = killAndVerify(
      ctx.targets.map((t) => t.proc),
      resolved,
    )
    killedPids.push(...outcome.killedPids)
    if (!outcome.finalListOk || outcome.finalProcesses === null) {
      const remaining = ctx.targets.map((t) => t.proc.pid)
      const message = `清理残留下载进程失败：终止后无法确认进程已退出（${outcome.listError ?? '进程表读取失败'}），残留 PID：${remaining.join('、')}`
      return {
        ok: false,
        killedPids,
        remainingPids: remaining,
        message,
        blockedByOtherInstance: ctx.otherActive.length > 0 ? true : undefined,
      }
    }
    finalProcesses = outcome.finalProcesses
  }

  const finalEntries = collectOwnedEntries(finalProcesses, [lib]).filter((e) => e.libraryId === lib.id)
  const finalByPid = new Map(finalProcesses.map((p) => [p.pid, p]))
  const finalCtx = computeTargets(finalEntries, finalByPid)
  const remainingTargets = finalCtx.targets.map((t) => t.proc.pid)
  const otherActive = finalCtx.otherActive.map((t) => t.proc.pid)
  const blockedByOtherInstance = otherActive.length > 0
  const ok = remainingTargets.length === 0 && !blockedByOtherInstance

  let message = ''
  if (!ok) {
    const parts: string[] = []
    if (remainingTargets.length > 0) {
      parts.push(`残留下载进程未能终止（PID ${remainingTargets.join('、')} 仍在运行）`)
    }
    if (blockedByOtherInstance) {
      parts.push(`检测到另一个正在运行的后台实例正在使用该照片库（PID ${otherActive.join('、')}）`)
    }
    message = `${parts.join('；')}。请重启后端或手动结束对应进程后再试`
  }

  return {
    ok,
    killedPids,
    remainingPids: uniquePids([...remainingTargets, ...otherActive]),
    message,
    blockedByOtherInstance: blockedByOtherInstance ? true : undefined,
  }
}

export interface TerminateSubtreeResult {
  ok: boolean
  remainingPids: number[]
  message: string
}

/**
 * 精确终止某次运行时子进程（PID 是 Node spawn 的 runner 根）及其 owned 后代，并复查确认。
 * PID 若已被无关进程复用（不再匹配该库/不再像 icloudpd）则视为原进程已退出，不误杀。
 */
export function terminateProcessSubtree(
  pid: number,
  opts: { library?: LibraryRow | null; deps?: ProcessCleanupDeps } = {},
): TerminateSubtreeResult {
  if (!Number.isFinite(pid) || pid <= 0) return { ok: true, remainingPids: [], message: '' }
  const resolved = resolveDeps(opts.deps)
  const lib = opts.library ?? null
  const initial = resolved.listProcesses()
  if (!initial.ok) {
    return {
      ok: false,
      remainingPids: [pid],
      message: `无法读取系统进程列表（${initial.error ?? '未知错误'}），无法确认下载进程已退出`,
    }
  }
  const byPid = new Map(initial.processes.map((p) => [p.pid, p]))
  const target = byPid.get(pid)
  if (!target) return { ok: true, remainingPids: [], message: '' }

  if (lib) {
    if (!processMatchesLibrary(target, lib)) {
      // PID 已被无关进程复用：原下载进程不在了
      return { ok: true, remainingPids: [], message: '' }
    }
  } else if (!isIcloudpdProcess(target)) {
    return { ok: true, remainingPids: [], message: '' }
  }

  const entries = lib
    ? collectOwnedEntries(initial.processes, [lib]).filter((e) => e.libraryId === lib.id)
    : collectOwnedEntries(initial.processes, []).filter(
        (e) => e.proc.pid === pid || isDescendantOf(e.proc, pid, byPid),
      )
  const targets: ProcessInfo[] = []
  for (const entry of entries) {
    if (entry.proc.pid === pid || isDescendantOf(entry.proc, pid, byPid)) targets.push(entry.proc)
  }
  if (!targets.some((p) => p.pid === pid)) targets.push(target)

  const outcome = killAndVerify(targets, resolved)
  if (!outcome.finalListOk) {
    return {
      ok: false,
      remainingPids: targets.map((p) => p.pid),
      message: `终止后无法确认下载进程已退出（${outcome.listError ?? '进程表读取失败'}）`,
    }
  }
  const remaining = outcome.pending.map((p) => p.pid)
  return {
    ok: remaining.length === 0,
    remainingPids: remaining,
    message: remaining.length === 0 ? '' : `终止下载进程失败（PID ${remaining.join('、')} 仍在运行）`,
  }
}

function isDescendantOf(proc: ProcessInfo, ancestorPid: number, byPid: Map<number, ProcessInfo>): boolean {
  let cur = proc
  const seen = new Set<number>([cur.pid])
  while (cur.parentPid != null) {
    if (cur.parentPid === ancestorPid) return true
    if (seen.has(cur.parentPid)) return false
    const parent = byPid.get(cur.parentPid)
    if (!parent) return false
    seen.add(parent.pid)
    cur = parent
  }
  return false
}

/* ============================== 运行登记 ============================== */

/** 记录一次同步子进程启动：先写内存表再写库（写库失败只告警，不拖垮下载本身） */
export function recordSyncProcessStarted(lib: LibraryRow, pid: number, kind: 'full' | 'inc'): void {
  if (!Number.isFinite(pid) || pid <= 0) return
  activeRecordedPids.set(lib.id, pid)
  try {
    upsertRunningSyncRuntime({
      libraryId: lib.id,
      pid,
      kind,
      startedAt: syncStateOf(lib.id).startedAt,
    })
  } catch (err) {
    log.warn(`[sync-guard] 写入同步运行登记失败（不影响下载）: ${(err as Error).message}`)
  }
}

/**
 * 清除某次同步子进程的登记。
 * 只在仍是当前登记 PID 时清除，旧进程迟到的 exit/error 事件不会误清新一轮任务的记录。
 */
export function clearSyncProcessRecord(libraryId: number, pid?: number | null): void {
  const activePid = activeRecordedPids.get(libraryId)
  if (activePid === undefined) return
  if (pid != null && activePid !== pid) return
  activeRecordedPids.delete(libraryId)
  try {
    clearSyncRuntimeIfPidMatches(libraryId, activePid)
  } catch (err) {
    log.warn(`[sync-guard] 清除同步运行登记失败: ${(err as Error).message}`)
  }
}

/** 无条件清掉某库的同步登记（新任务开始覆盖旧 interrupted、删库清理时使用） */
export function clearSyncRuntimeRecord(libraryId: number): void {
  activeRecordedPids.delete(libraryId)
  try {
    deleteSyncRuntime(libraryId)
  } catch (err) {
    log.warn(`[sync-guard] 清除同步运行登记失败: ${(err as Error).message}`)
  }
}

/* ============================== 启动清扫 ============================== */

function adaptDeps(deps: ProcessCleanupDeps | undefined): ResolvedDeps {
  return resolveDeps(deps)
}

/**
 * 启动恢复：从进程表清扫所有本应用 icloudpd 孤儿（无论 DB 是否有记录），并恢复界面状态。
 *
 * - 进程表读取失败：绝不标记任何 interrupted/清 PID，保留 running 记录供激活时阻断提示；
 * - 终止后复查失败：保留/写入 running + 残留 PID，记录错误，不显示「已停止」；
 * - 存在另一个活跃非本进程实例的同库进程：不杀、不碰其 running 登记，日志告警并记入 blockedLibraryIds；
 * - 只清掉孤儿认证/云对齐/云删除进程而没有同步进程时，不伪造同步中断记录。
 */
export function recoverStaleSyncProcessesOnStartup(deps: ProcessCleanupDeps = {}): SyncRecoveryResult {
  const resolved = adaptDeps(deps)
  const rows = listRunningSyncRuntimes()
  const libs = listLibraries()
  const libById = new Map(libs.map((l) => [l.id, l]))
  const rowByLib = new Map(rows.map((r) => [r.libraryId, r]))
  const initial = resolved.listProcesses()

  if (!initial.ok) {
    const msg = `启动清理同步进程失败：无法读取系统进程列表（${initial.error ?? '未知错误'}），无法确认上次下载进程是否已停止`
    log.error(`[sync-guard] ${msg}`)
    return {
      ok: false,
      killedPids: [],
      interruptedLibraryIds: [],
      remainingPids: rows.map((r) => r.pid).filter((p): p is number => p != null && p > 0),
      errors: [msg],
    }
  }

  const initialEntries = collectOwnedEntries(initial.processes, libs)
  const initialByPid = new Map(initial.processes.map((p) => [p.pid, p]))
  const initialCtx = computeTargets(initialEntries, initialByPid)
  const orphanTargets = initialCtx.targets.filter((t) => t.reason === 'orphan')

  const orphanTargetsByLib = new Map<number, TargetEntry[]>()
  for (const t of orphanTargets) {
    const arr = orphanTargetsByLib.get(t.entry.libraryId) ?? []
    arr.push(t)
    orphanTargetsByLib.set(t.entry.libraryId, arr)
  }
  const initialOtherByLib = new Map<number, number[]>()
  for (const t of initialCtx.otherActive) {
    const arr = initialOtherByLib.get(t.entry.libraryId) ?? []
    arr.push(t.proc.pid)
    initialOtherByLib.set(t.entry.libraryId, arr)
  }

  let finalProcesses = initial.processes
  let finalListOk = true
  let finalListError: string | undefined
  let killedPids: number[] = []

  if (orphanTargets.length > 0) {
    const outcome = killAndVerify(
      orphanTargets.map((t) => t.proc),
      resolved,
    )
    killedPids = outcome.killedPids
    finalListOk = outcome.finalListOk
    finalListError = outcome.listError
    if (outcome.finalProcesses !== null) finalProcesses = outcome.finalProcesses
    else finalListOk = false
  } else {
    finalListOk = true
  }
  const finalEntries = finalListOk ? collectOwnedEntries(finalProcesses, libs) : []
  const finalByPid = new Map(finalProcesses.map((p) => [p.pid, p]))

  const allLibIds = new Set<number>([
    ...libs.map((l) => l.id),
    ...rows.map((r) => r.libraryId),
    ...initialEntries.map((e) => e.libraryId),
  ])

  const interruptedLibraryIds: number[] = []
  const remainingPids: number[] = []
  const errors: string[] = []
  const blockedLibraryIds: number[] = []

  for (const id of allLibIds) {
    const lib = libById.get(id) ?? null
    const row = rowByLib.get(id)
    const initialLibEntries = initialEntries.filter((e) => e.libraryId === id)
    const initialOrphanTargets = orphanTargetsByLib.get(id) ?? []
    const hasInitialOrphans = initialOrphanTargets.length > 0
    if (!row && !hasInitialOrphans) continue
    if (!lib) {
      // 库已从注册表删除：登记记录直接清理；残留孤儿该杀的已杀，不再为不存在的库恢复界面状态
      if (row) deleteSyncRuntime(id)
      if (hasInitialOrphans) {
        if (!finalListOk) {
          const pids = initialOrphanTargets.map((t) => t.proc.pid)
          const msg = `启动清理同步进程失败（已删除的库 id=${id}，残留 PID：${pids.join('、')}；${finalListError ?? '读取进程表失败'}）`
          errors.push(msg)
          remainingPids.push(...pids)
          log.error(`[sync-guard] ${msg}`)
        } else {
          log.warn(`[sync-guard] 已清理已删除库 id=${id} 的残留 icloudpd 进程`)
        }
      }
      continue
    }

    let finalOrphanPids: number[] = []
    let finalOtherPids: number[] = []
    let failureToConfirm = false

    if (!finalListOk) {
      // 终止后无法重新读取进程表：不能确认任何目标已退出
      failureToConfirm = hasInitialOrphans
      finalOrphanPids = hasInitialOrphans ? initialOrphanTargets.map((t) => t.proc.pid) : []
      finalOtherPids = initialOtherByLib.get(id) ?? []
    } else {
      const finalLibEntries = finalEntries.filter((e) => e.libraryId === id)
      const finalLibCtx = computeTargets(finalLibEntries, finalByPid)
      finalOrphanPids = finalLibCtx.targets.filter((t) => t.reason === 'orphan').map((t) => t.proc.pid)
      finalOtherPids = finalLibCtx.otherActive.map((t) => t.proc.pid)
    }

    if (finalOtherPids.length > 0) {
      const name = lib?.name ?? `库 ${id}`
      log.warn(
        `[sync-guard] 检测到另一个活跃实例正在使用照片库「${name}」(id=${id}, PID ${finalOtherPids.join('、')})，不终止也不改写其运行登记`,
      )
      blockedLibraryIds.push(id)
      continue
    }

    const cleanupFailed = failureToConfirm || finalOrphanPids.length > 0
    if (cleanupFailed) {
      const pids = uniquePids(finalOrphanPids)
      const reason = !finalListOk ? (finalListError ?? '读取进程表失败') : `终止后进程仍存活`
      const msg = `启动清理同步进程失败（库 ${lib?.name ?? id} id=${id}，残留 PID：${pids.join('、') || '未知'}；${reason}）`
      errors.push(msg)
      remainingPids.push(...pids)
      log.error(`[sync-guard] ${msg}`)

      const inferredKind =
        initialOrphanTargets.find((t) => t.entry.isSyncDirectory)?.entry.parsed.untilFound ||
        initialLibEntries.some((e) => e.isSyncDirectory && e.parsed.untilFound)
          ? 'inc'
          : 'full'
      const kind = row?.kind ?? inferredKind
      if (pids.length > 0) {
        // 保留 running 记录并写入残留 PID，激活库时会显示阻断态而不是「已停止」
        upsertRunningSyncRuntime({
          libraryId: id,
          pid: pids[0]!,
          kind,
          startedAt: row?.startedAt ?? null,
        })
      }
      continue
    }

    if (row) {
      markSyncRuntimeInterrupted(id)
      interruptedLibraryIds.push(id)
      log.info(`[sync-guard] 上次同步进程已清理/不存在（库 ${lib?.name ?? id} id=${id}）`)
      continue
    }

    // 没有 running 记录，但确实杀掉/发现了本库的同步孤儿：补记 interrupted 供界面恢复提示
    const syncOrphan = initialOrphanTargets.find((t) => t.entry.isSyncDirectory)
    if (syncOrphan) {
      const kind = syncOrphan.entry.parsed.untilFound ? 'inc' : 'full'
      upsertInterruptedSyncRuntime({ libraryId: id, kind })
      interruptedLibraryIds.push(id)
      log.warn(
        `[sync-guard] 已清理无登记记录的同步孤儿 pid=${syncOrphan.proc.pid}（库 ${lib?.name ?? id} id=${id}）`,
      )
    } else if (hasInitialOrphans) {
      log.warn(
        `[sync-guard] 已清理无登记记录的 icloudpd 进程 pid=${initialOrphanTargets.map((t) => t.proc.pid).join('、')}（库 id=${id}）`,
      )
    }
  }

  if (killedPids.length > 0) {
    log.warn(`[sync-guard] 启动清扫已确认终止遗留进程 PID：${killedPids.join('、')}`)
  }

  return {
    ok: errors.length === 0,
    killedPids,
    interruptedLibraryIds,
    remainingPids: uniquePids(remainingPids),
    errors,
    blockedLibraryIds: blockedLibraryIds.length > 0 ? blockedLibraryIds : undefined,
  }
}

/* ============================== 界面状态恢复 ============================== */

function applyInterruptedState(
  libraryId: number,
  row: {
    kind: 'full' | 'inc'
    startedAt: string | null
    updatedAt: string
  },
): void {
  const state = syncStateOf(libraryId)
  state.status = 'error'
  state.phase = 'idle'
  state.watcherCollecting = false
  state.libraryId = libraryId
  state.kind = row.kind
  state.message = SYNC_INTERRUPTED_MESSAGE
  state.downloaded = 0
  state.startedAt = row.startedAt
  state.finishedAt = row.updatedAt
  state.pid = null
  state.errorKind = 'unknown'
  state.retryAttempt = 0
  state.retryMax = 0
  state.retryAt = null
  state.log = []
}

/**
 * 库首次激活时的同步状态恢复：
 * - interrupted 记录 → 现有「error + 继续拉取」提示；
 * - 残留 running 记录（本进程并没有在跑）→ 先做一次库级清理：
 *     · 清干净 → 改写 interrupted 并显示继续拉取；
 *     · 清不掉/被另一实例占用 → 恢复成 running + 明确的含 PID 文案，保持 busy 阻止新任务，
 *       用户点「取消同步」会再次重试清理，成功后才清记录。
 */
export function hydrateInterruptedSyncForLibrary(libraryId: number, deps: ProcessCleanupDeps = {}): boolean {
  const row = getSyncRuntime(libraryId)
  if (!row) return false
  const state = syncStateOf(libraryId)
  if (state.status !== 'idle') return false

  if (row.status === 'interrupted') {
    applyInterruptedState(libraryId, row)
    return true
  }

  // status === 'running' 且本进程没有登记过这次子进程：说明是上次进程残留的未恢复记录
  if (activeRecordedPids.has(libraryId)) return false
  const lib = getLibraryById(libraryId)
  if (!lib) return false
  const cleanup = cleanupResidualProcessesForLibrary(lib, deps)
  if (cleanup.ok) {
    markSyncRuntimeInterrupted(libraryId)
    const updated = getSyncRuntime(libraryId)
    applyInterruptedState(
      libraryId,
      updated ?? { kind: row.kind, startedAt: row.startedAt, updatedAt: new Date().toISOString() },
    )
    log.info(`[sync-guard] 库 ${lib.name} id=${libraryId} 残留同步进程已清理，恢复为可继续拉取`)
    return true
  }

  state.status = 'running'
  state.phase = 'downloading'
  state.watcherCollecting = false
  state.libraryId = libraryId
  state.kind = row.kind
  state.message = `上次同步进程清理失败：${cleanup.message}。请点击「取消同步」重试清理`
  state.downloaded = 0
  state.startedAt = row.startedAt
  state.finishedAt = null
  state.pid = cleanup.remainingPids[0] ?? row.pid
  state.errorKind = null
  state.retryAttempt = 0
  state.retryMax = 0
  state.retryAt = null
  state.log = []
  log.error(
    `[sync-guard] 库 ${lib.name} id=${libraryId} 上次同步进程清理失败，残留 PID：${cleanup.remainingPids.join('、') || '未知'}`,
  )
  return true
}

/** 进程 exit 钩子的同步兜底：尽力同步终止仍在本进程登记的下载进程（Job Object 是主保障） */
export function killActiveSyncProcessesSync(): void {
  for (const pid of activeRecordedPids.values()) {
    killProcessTreeDefault(pid)
  }
  activeRecordedPids.clear()
}

/** 测试隔离：清空内存登记表与默认 deps 注入（不触碰 DB） */
export function resetSyncProcessGuardForTest(): void {
  activeRecordedPids.clear()
  testDefaultDepsOverride = null
}
