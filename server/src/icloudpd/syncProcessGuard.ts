/**
 * 同步下载子进程防孤儿保护（sync_runtime 登记 + 启动恢复）。
 *
 * 背景：Windows 上 `tsx watch` 重启后端走 TerminateProcess，SIGINT/exit 等 JS 钩子不会执行；
 * 正在下载的 icloudpd 会被系统接管继续跑，成为没人管、无法取消、界面也不可见的孤儿进程。
 *
 * 三层保护：
 *   1. 运行中：spawn 成功立即把 { library_id, pid, kind } 写进 meta.db（sync_runtime）；
 *      正常退出 / 取消 / 重试替换 / 删库时按 PID 清除（旧 exit 事件不会误清新任务）。
 *   2. 下次启动（主保护）：扫描仍为 running 的记录，校验 PID 存活且命令行确实是
 *      「本应用 + 该库目录」的 icloudpd，才杀进程树；随后标为 interrupted。
 *   3. 进程 exit 钩子（辅助）：见 killActiveSyncProcessesSync，尽力同步杀仍在本进程登记的
 *      下载进程；TerminateProcess 不触发，但正常 process.exit 路径可兜一层。
 *
 * 首次打开被中断的库时，hydrateInterruptedSyncForLibrary 把内存同步状态恢复成
 * 「error + 继续拉取」——沿用现有前端恢复入口，无需新增 API 字段。
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { getLibraryById, libraryIcloudDir, type LibraryRow } from '../db/libraries.js'
import {
  clearSyncRuntimeIfPidMatches,
  deleteSyncRuntime,
  getSyncRuntime,
  listRunningSyncRuntimes,
  markSyncRuntimeInterrupted,
  upsertRunningSyncRuntime,
} from '../db/syncRuntime.js'
import { createLogger } from '../core/logger.js'
import { syncStateOf } from './state.js'

const log = createLogger('sync-guard')

export const SYNC_INTERRUPTED_MESSAGE = '上次同步被异常中断，后台下载已停止，请点击「继续拉取」补齐缺失文件'

/** 本进程当前登记在跑的同步子进程：libraryId → pid（用于 exit 钩子与旧 exit 防误清） */
const activeRecordedPids = new Map<number, number>()

export interface ProcessProbeResult {
  alive: boolean
  commandLine: string | null
}

export interface SyncRecoveryDeps {
  inspectProcess?: (pid: number) => ProcessProbeResult
  killProcessTree?: (pid: number) => void
}

/** 记录一次同步子进程启动（失败仅告警，不能拖垮下载本身） */
export function recordSyncProcessStarted(lib: LibraryRow, pid: number, kind: 'full' | 'inc'): void {
  if (!Number.isFinite(pid) || pid <= 0) return
  try {
    upsertRunningSyncRuntime({
      libraryId: lib.id,
      pid,
      kind,
      startedAt: syncStateOf(lib.id).startedAt,
    })
    activeRecordedPids.set(lib.id, pid)
  } catch (err) {
    log.warn(`[sync-guard] 写入同步运行登记失败（不影响下载）: ${(err as Error).message}`)
  }
}

/**
 * 清除某次同步子进程的登记。
 *
 * 只在仍是当前登记 PID 时清除，旧进程迟到的 exit/error 事件不会误清新一轮任务的记录。
 * 没有内存登记时直接跳过，避免在未启动过下载的场景触碰 meta.db（单测尤其重要）。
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

/** 进程命令行是否确实是本应用针对该库 icloud 目录的 icloudpd */
export function matchesSyncProcessCommandLine(commandLine: string | null, icloudDir: string): boolean {
  if (!commandLine) return false
  const normalize = (text: string) => text.replace(/\\/g, '/').replace(/\/+/g, '/').toLowerCase()
  const cmd = normalize(commandLine)
  const expected = normalize(icloudDir).replace(/\/$/, '')
  return cmd.includes('icloudpd') && cmd.includes(expected)
}

/** 默认的进程探测：Windows 用 CIM 取命令行；其他平台用 kill(pid,0) + /proc 或 ps */
function inspectProcessDefault(pid: number): ProcessProbeResult {
  if (process.platform === 'win32') {
    const script =
      `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; ` +
      `$p=Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}' -ErrorAction SilentlyContinue; ` +
      `if ($null -eq $p) { Write-Output 'GONE' } else { Write-Output ('ALIVE' + [char]9 + [string]$p.CommandLine) }`
    try {
      const res = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 5000,
      })
      const stdout = (res.stdout ?? '').replace(/^\uFEFF/, '').trim()
      if (res.status === 0 && stdout) {
        if (stdout === 'GONE') return { alive: false, commandLine: null }
        if (stdout.startsWith('ALIVE\t')) {
          return { alive: true, commandLine: stdout.slice('ALIVE\t'.length) }
        }
      }
    } catch {
      // 落到下面的存活探针，至少不误杀
    }
    try {
      process.kill(pid, 0)
      return { alive: true, commandLine: null }
    } catch {
      return { alive: false, commandLine: null }
    }
  }

  try {
    process.kill(pid, 0)
  } catch {
    return { alive: false, commandLine: null }
  }
  try {
    const raw = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8')
    return { alive: true, commandLine: raw.replace(/\0/g, ' ').trim() }
  } catch {
    const ps = spawnSync('ps', ['-p', String(pid), '-o', 'command='], {
      encoding: 'utf8',
      timeout: 3000,
    })
    return { alive: true, commandLine: ps.status === 0 ? (ps.stdout ?? '').trim() : null }
  }
}

/** 终止整棵进程树（Windows 用 taskkill /T；PyInstaller 有真实子进程） */
function killProcessTreeDefault(pid: number): void {
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/F', '/T', '/PID', String(pid)], {
        windowsHide: true,
        stdio: 'ignore',
      })
    } catch {
      // 已退出或无权限：记录留给上层日志
    }
    return
  }
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    // 已退出
  }
}

export interface SyncRecoveryResult {
  /** 确认身份并清理掉的遗留进程 PID */
  killedPids: number[]
  /** 已标为 interrupted（等待库首次激活时恢复界面提示）的库 id */
  interruptedLibraryIds: number[]
}

/**
 * 启动恢复：清理上次异常退出遗留的同步下载进程，并把记录标为 interrupted。
 *
 * 必须在 getMetaDb() 之后、app.listen() 之前调用；只有存在 running 记录时才会执行进程探测。
 * 只有「PID 存活 + 命令行同时命中 icloudpd 与本库 icloud 目录」才杀，防 PID 复用误杀无关进程。
 */
export function recoverStaleSyncProcessesOnStartup(deps: SyncRecoveryDeps = {}): SyncRecoveryResult {
  const inspect = deps.inspectProcess ?? inspectProcessDefault
  const killTree = deps.killProcessTree ?? killProcessTreeDefault
  const rows = listRunningSyncRuntimes()
  const killedPids: number[] = []
  const interruptedLibraryIds: number[] = []

  for (const row of rows) {
    const lib = getLibraryById(row.libraryId)
    if (!lib) {
      // 库已不存在，登记表残留直接清掉
      deleteSyncRuntime(row.libraryId)
      continue
    }
    if (row.pid != null && row.pid > 0) {
      const probe = inspect(row.pid)
      if (probe.alive) {
        const expectedDir = libraryIcloudDir(lib.library_root)
        if (matchesSyncProcessCommandLine(probe.commandLine, expectedDir)) {
          killTree(row.pid)
          killedPids.push(row.pid)
          log.warn(
            `[sync-guard] 已清理上次异常退出遗留的同步下载进程 pid=${row.pid}（库 ${lib.name} id=${lib.id}）`,
          )
        } else {
          log.warn(
            `[sync-guard] 遗留记录 pid=${row.pid} 仍存活，但命令行与本库下载不符（可能 PID 复用），未终止`,
          )
        }
      } else {
        log.info(`[sync-guard] 上次同步进程 pid=${row.pid} 已不存在（库 ${lib.name} id=${lib.id}）`)
      }
    }
    markSyncRuntimeInterrupted(row.libraryId)
    interruptedLibraryIds.push(row.libraryId)
  }

  return { killedPids, interruptedLibraryIds }
}

/**
 * 库首次激活时恢复被中断的界面状态：沿用现有 error + syncResumable 的「继续拉取」入口。
 * 已有活动任务状态时（非 idle）不覆盖；没有 interrupted 记录时无副作用。
 */
export function hydrateInterruptedSyncForLibrary(libraryId: number): boolean {
  const row = getSyncRuntime(libraryId)
  if (!row || row.status !== 'interrupted') return false
  const state = syncStateOf(libraryId)
  if (state.status !== 'idle') return false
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
  return true
}

/** 进程 exit 钩子的同步兜底：终止本进程仍登记在跑的所有同步子进程（不发 DB 操作） */
export function killActiveSyncProcessesSync(): void {
  for (const pid of activeRecordedPids.values()) {
    killProcessTreeDefault(pid)
  }
  activeRecordedPids.clear()
}

/** 测试隔离：清空内存登记表（不触碰 DB） */
export function resetSyncProcessGuardForTest(): void {
  activeRecordedPids.clear()
}
