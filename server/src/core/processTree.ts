/**
 * 跨平台进程表读取与进程树终止（纯 OS 能力，可注入，不依赖任何业务模块）。
 *
 * 为什么需要它：
 *   之前 syncProcessGuard 只信 meta.db 里的一行 PID 记录——记录被覆盖、写失败或命令行
 *   探测失败时，孤儿 icloudpd 就完全隐形。事实源应该是操作系统当前的进程表：
 *   列举所有进程（含父 PID、创建时间、命令行）→ 按「本应用 + 本库路径」精确筛选 →
 *   判断是否已经失去活的父进程（孤儿）→ 终止并复查到确实消失。
 *
 * Windows 用 PowerShell CIM 一次取全量进程（单次调用，比逐 PID 查快很多）；
 * 其他平台用 ps 降级（createdAtMs 可能为空，孤儿判断退化为看父 PID 是否存在）。
 */
import { spawnSync } from 'node:child_process'

export interface ProcessInfo {
  pid: number
  parentPid: number | null
  name: string
  executablePath: string | null
  commandLine: string | null
  /** 进程创建时间（Unix 毫秒）；用于识别 PID 复用与跨快照身份确认，拿不到时为 null */
  createdAtMs: number | null
}

export interface ProcessListResult {
  ok: boolean
  processes: ProcessInfo[]
  error?: string
}

export interface KillTreeResult {
  ok: boolean
  error?: string
}

function toNullableString(v: unknown): string | null {
  if (v === null || v === undefined) return null
  const s = String(v)
  return s.length > 0 ? s : null
}

function toNullableNumber(v: unknown): number | null {
  if (v === null || v === undefined) return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

function normalizeRawProcesses(parsed: unknown): ProcessInfo[] {
  const rawList = Array.isArray(parsed) ? parsed : parsed ? [parsed] : []
  const out: ProcessInfo[] = []
  for (const raw of rawList) {
    if (!raw || typeof raw !== 'object') continue
    const r = raw as Record<string, unknown>
    const pid = Number(r.pid)
    if (!Number.isFinite(pid) || pid <= 0) continue
    const parent = r.parentPid === null || r.parentPid === undefined ? null : Number(r.parentPid)
    out.push({
      pid: Math.trunc(pid),
      parentPid: Number.isFinite(parent) && parent! > 0 ? Math.trunc(parent!) : null,
      name: toNullableString(r.name) ?? '',
      executablePath: toNullableString(r.executablePath),
      commandLine: toNullableString(r.commandLine),
      createdAtMs: toNullableNumber(r.createdAtMs),
    })
  }
  return out
}

const WIN_PROCESS_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ProgressPreference = 'SilentlyContinue'
$items = @(Get-CimInstance Win32_Process | ForEach-Object {
  $ms = $null
  if ($_.CreationDate) {
    try { $ms = ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } catch { $ms = $null }
  }
  [pscustomobject]@{
    pid = [int]$_.ProcessId
    parentPid = [int]$_.ParentProcessId
    name = [string]$_.Name
    executablePath = if ($_.ExecutablePath) { [string]$_.ExecutablePath } else { $null }
    commandLine = if ($_.CommandLine) { [string]$_.CommandLine } else { $null }
    createdAtMs = $ms
  }
})
ConvertTo-Json -InputObject $items -Compress -Depth 3
`

/** 读取当前系统全量进程表。失败时明确返回 ok:false，调用方绝不能把失败当成「没有进程」。 */
export function listProcessesDefault(): ProcessListResult {
  if (process.platform === 'win32') {
    try {
      const res = spawnSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', WIN_PROCESS_SCRIPT],
        {
          encoding: 'utf8',
          windowsHide: true,
          timeout: 15_000,
          maxBuffer: 32 * 1024 * 1024,
        },
      )
      if (res.error) {
        return { ok: false, processes: [], error: res.error.message }
      }
      const stdout = (res.stdout ?? '').replace(/^\uFEFF/, '').trim()
      if (res.status !== 0) {
        const detail = (res.stderr ?? '').trim().slice(0, 300)
        return { ok: false, processes: [], error: detail || `powershell 退出码 ${res.status}` }
      }
      if (!stdout) return { ok: false, processes: [], error: '进程表输出为空' }
      const parsed: unknown = JSON.parse(stdout)
      return { ok: true, processes: normalizeRawProcesses(parsed) }
    } catch (err) {
      return { ok: false, processes: [], error: (err as Error).message }
    }
  }

  try {
    const res = spawnSync('ps', ['-ax', '-o', 'pid=,ppid=,comm=,args='], {
      encoding: 'utf8',
      timeout: 10_000,
      maxBuffer: 16 * 1024 * 1024,
    })
    if (res.error) return { ok: false, processes: [], error: res.error.message }
    if (res.status !== 0) {
      return { ok: false, processes: [], error: (res.stderr ?? '').trim() || `ps 退出码 ${res.status}` }
    }
    const processes: ProcessInfo[] = []
    for (const line of (res.stdout ?? '').split(/\r?\n/)) {
      const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\S+)\s*(.*)$/)
      if (!m) continue
      const pid = Number(m[1])
      const ppid = Number(m[2])
      if (!Number.isFinite(pid) || pid <= 0) continue
      processes.push({
        pid,
        parentPid: Number.isFinite(ppid) && ppid > 0 ? ppid : null,
        name: m[3] ?? '',
        executablePath: null,
        commandLine: (m[4] ?? '').trim() || null,
        createdAtMs: null,
      })
    }
    return { ok: true, processes }
  } catch (err) {
    return { ok: false, processes: [], error: (err as Error).message }
  }
}

/**
 * 终止整棵进程树。Windows 用 taskkill /F /T；其他平台按进程组/单进程兜底。
 * 这里只负责「发出终止并返回命令是否成功」，进程是否真的消失必须由调用方重新列举确认。
 */
export function killProcessTreeDefault(pid: number): KillTreeResult {
  if (process.platform === 'win32') {
    try {
      const res = spawnSync('taskkill', ['/F', '/T', '/PID', String(pid)], {
        windowsHide: true,
        stdio: 'ignore',
        timeout: 10_000,
      })
      if (res.error) return { ok: false, error: res.error.message }
      // 128：进程已不存在（可能是复查前自己退出了），按成功处理，最终仍会以复查为准
      if (res.status === 0 || res.status === 128) return { ok: true }
      return { ok: false, error: `taskkill 退出码 ${res.status}` }
    } catch (err) {
      return { ok: false, error: (err as Error).message }
    }
  }
  try {
    process.kill(pid, 'SIGKILL')
    return { ok: true }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ESRCH') return { ok: true }
    return { ok: false, error: (err as Error).message }
  }
}

/** 同步短暂等待（杀进程后给系统一点回收时间；不阻塞事件循环之外的异步任务） */
export function sleepSyncDefault(ms: number): void {
  if (ms <= 0) return
  const arr = new Int32Array(new SharedArrayBuffer(4))
  Atomics.wait(arr, 0, 0, ms)
}
