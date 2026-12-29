/**
 * 云端对齐检查：云端清单采集
 *
 * 用 icloudpd 的 `--only-print-filenames` 跑一遍「假下载」：它按真实下载逻辑
 * 遍历云端资产、算出每个文件的落盘路径并打印，但不写任何本地文件、不碰云端。
 * 把 `--directory` 指向空的探针目录，就能拿到**全量**清单（本地已有文件不会打印，
 * 所以必须用一个没有任何文件的新目录）。
 *
 * 这个模块只负责「跑进程 + 解析输出 + 报告异常」，不做可信度判定（见 index.ts），
 * 也不认识资产表 —— 保持可单测。
 */
import { spawnSync, type ChildProcess } from 'node:child_process'
import path from 'node:path'
import { spawnIcloudpd } from '../icloudpd/spawnIcloudpd.js'
import { buildInventoryArgs } from './args.js'
import { isListingIncompleteLine } from '../icloudpd/listingCheck.js'
import { libraryPaths } from '../core/libraryRuntime.js'

/** 清单超时：万级资产在 CN 区实测分钟级，15 分钟足够，超时视为失败而不是「云端空了」 */
const INVENTORY_TIMEOUT_MS = 15 * 60_000

/** stderr 保留尾部行数（用于失败时给用户看真正的原因） */
const STDERR_TAIL = 20

export interface CloudFile {
  /** 相对探针目录的路径，统一正斜杠、保留原大小写 */
  relPath: string
  /** icloudpd 打印的原始绝对路径 */
  absPath: string
}

export interface InventoryResult {
  exitCode: number | null
  files: CloudFile[]
  /** stdout 的非空行数（= files.length + unparsed.length，用于解析率校验） */
  stdoutLines: number
  /** 无法归一到探针目录的行（前 20 条留样） */
  unparsed: string[]
  /** stderr 尾部（失败时拼进错误信息） */
  stderr: string[]
  /** 输出中出现的「云端数量与列表不一致 / 列表提前结束」告警（去重前的原行，最多留 5 条） */
  listingWarnings: string[]
  timedOut: boolean
}

export interface CollectOptions {
  account: string
  probeDir: string
  cookieDir: string
  /** 每解析出一行回调一次（前端进度用），高频调用，实现方要轻量 */
  onProgress?: (count: number) => void
}

/** libraryId → 正在运行的清单进程；不同库的清单互不干扰 */
const activeProcs = new Map<number, ChildProcess>()

function scopeKey(): number {
  return libraryPaths().libraryId ?? 0
}

/** 杀进程树（PyInstaller 打包的 exe 有真实子进程，只 kill 父进程会留下残骸） */
function killTree(child: ChildProcess): void {
  const pid = child.pid
  if (pid === undefined) return
  try {
    spawnSync('taskkill', ['/F', '/T', '/PID', String(pid)], { windowsHide: true, stdio: 'ignore' })
  } catch {
    try {
      child.kill()
    } catch {
      // 已退出
    }
  }
}

/** 取消正在跑的清单进程（当前库或指定库）；没有任务时是空操作。 */
export function cancelInventory(libraryId: number = scopeKey()): void {
  const child = activeProcs.get(libraryId)
  activeProcs.delete(libraryId)
  if (child && !child.killed) killTree(child)
}

/**
 * 把 icloudpd 打印的一行归一成「相对探针目录的路径」。
 *
 * 返回 null 表示这一行不能当作清单项：空行、日志行、不在探针目录下、就是目录本身。
 * 单独导出便于单测（Windows 路径大小写、正反斜杠、越界都是易错点）。
 */
export function toRelFromProbe(probeDir: string, line: string): string | null {
  // icloudpd 可能给路径加引号；行尾 \r 在 Windows 下很常见
  const trimmed = line.trim().replace(/^"(.*)"$/, '$1')
  if (!trimmed) return null
  const rel = path.relative(probeDir, trimmed)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null
  return rel.replace(/\\/g, '/')
}

/**
 * 跑一次清单，返回解析结果。
 *
 * 失败（spawn 失败 / 超时）也会 resolve，由调用方根据 exitCode / timedOut 判定；
 * 只有「根本起不来进程」才 reject —— 那属于环境问题，不是清单内容问题。
 */
export function collectCloudInventory(opts: CollectOptions): Promise<InventoryResult> {
  return new Promise((resolve, reject) => {
    const args = buildInventoryArgs({
      account: opts.account,
      probeDir: opts.probeDir,
      cookieDir: opts.cookieDir,
    })

    let child: ChildProcess
    try {
      child = spawnIcloudpd(args, {
        // stdin 必须关闭：PyInstaller 的 getpass 会尝试读控制台，
        // 给它一个管道反而可能挂起（认证流程已单独走 webui 桥接，这里不需要交互）
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env: {
          ...process.env,
          // Windows 控制台默认 cp936，清单里有中文/特殊字符路径时按 utf8 解码会乱
          PYTHONIOENCODING: 'utf-8',
          PYTHONUTF8: '1',
        },
      })
    } catch (err) {
      reject(new Error(`无法启动 icloudpd：${(err as Error).message}`))
      return
    }
    const ownerKey = scopeKey()
    activeProcs.set(ownerKey, child)

    const files: CloudFile[] = []
    const unparsed: string[] = []
    const listingWarnings: string[] = []
    let stdoutLines = 0
    let stderr: string[] = []
    let stdoutBuf = ''
    let stderrBuf = ''
    let timedOut = false

    const recordListingWarning = (text: string): void => {
      if (!isListingIncompleteLine(text)) return
      if (listingWarnings.length < 5) listingWarnings.push(text.slice(0, 300))
    }

    const timer = setTimeout(() => {
      timedOut = true
      killTree(child)
    }, INVENTORY_TIMEOUT_MS)

    const handleLine = (line: string): void => {
      const raw = line.replace(/\r$/, '')
      if (!raw.trim()) return
      recordListingWarning(raw)
      stdoutLines++
      const rel = toRelFromProbe(opts.probeDir, raw)
      if (!rel) {
        // 只留前 20 条样本，避免异常时把上万行塞进内存
        if (unparsed.length < 20) unparsed.push(raw.trim().slice(0, 300))
        return
      }
      files.push({ relPath: rel, absPath: raw.trim() })
      opts.onProgress?.(files.length)
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBuf += chunk.toString('utf8')
      const lines = stdoutBuf.split('\n')
      stdoutBuf = lines.pop() ?? ''
      for (const line of lines) handleLine(line)
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrBuf += chunk.toString('utf8')
      const parts = stderrBuf.split(/\r?\n/)
      stderrBuf = parts.pop() ?? ''
      for (const part of parts) {
        const text = part.trim()
        if (!text) continue
        recordListingWarning(text)
        stderr.push(text)
        if (stderr.length > STDERR_TAIL) stderr.shift()
      }
    })

    child.on('error', (err) => {
      clearTimeout(timer)
      if (activeProcs.get(ownerKey) === child) activeProcs.delete(ownerKey)
      reject(new Error(`icloudpd 启动失败：${err.message}`))
    })

    child.on('close', (code) => {
      clearTimeout(timer)
      if (activeProcs.get(ownerKey) === child) activeProcs.delete(ownerKey)
      // 最后一行可能没有换行符
      if (stdoutBuf.trim()) handleLine(stdoutBuf)
      // Windows Job Object 启动器在真正 icloudpd 起不来时退出并带固定前缀；
      // 这种情况视为环境启动失败（reject），不能当成「云端清单为空」继续走对比。
      if (code !== 0) {
        const runnerFailure = [...stderr, stderrBuf.trim()].find((line) =>
          line.startsWith('icloudpd-job-runner:'),
        )
        if (runnerFailure) {
          reject(new Error(`icloudpd 启动失败：${runnerFailure}`))
          return
        }
      }
      resolve({ exitCode: code, files, stdoutLines, unparsed, stderr, listingWarnings, timedOut })
    })
  })
}
