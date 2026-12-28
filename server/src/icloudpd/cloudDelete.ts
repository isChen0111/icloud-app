/**
 * icloudpd 云端删除适配：跑 icloudpd 执行删除（dry-run / 真删）
 *
 * 视频迁移和照片墙删除云端共用这一条受控路径；实现只关心 icloudpd 命令与日志契约，
 * 不读任何业务状态、不拼业务文案。
 *
 * 刻意与 clouddiff/inventory.ts 分开：那个是「只读清单」，这个是「唯一会写云端的进程」。
 * 两者共用的是 spawn 的细节（Windows 编码、杀进程树、超时），但**参数来源与安全边界完全不同**，
 * 合并成一个文件会让人很难一眼看清「哪条路径会删东西」。
 *
 * 输出处理：stdout 与 stderr 都收进同一个数组。icloudpd 的删除日志在不同版本里
 * 走 stdout 还是 stderr 并不稳定（上游 logging 用默认 handler），
 * 分类逻辑只依赖文本形态（见 deleteList.ts），所以两条流合并解析最稳。
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { config } from '../config.js'
import { assertSafeDeleteArgs, buildDeleteArgs, type DeleteArgsInput } from './deleteArgs.js'
import { libraryPaths } from '../core/libraryRuntime.js'

/** 删除超时：100 条在 CN 区实测秒级到分钟级，10 分钟足够；超时视为失败，不做「部分成功」推断 */
const DELETE_TIMEOUT_MS = 10 * 60_000

/** stderr 保留尾部行数 */
const TAIL = 30

export interface CloudDeleteResult {
  exitCode: number | null
  /** stdout + stderr 的全部行（分类用） */
  lines: string[]
  /** stderr 尾部（失败时给用户看原因） */
  stderrTail: string[]
  timedOut: boolean
}

/** libraryId → 正在运行的删除进程（迁移按库独立） */
const activeProcs = new Map<number, ChildProcess>()

function scopeKey(): number {
  return libraryPaths().libraryId ?? 0
}

/** 当前进程 pid（前端不需要，仅日志/诊断） */
export function currentDeletePid(libraryId: number = scopeKey()): number | null {
  return activeProcs.get(libraryId)?.pid ?? null
}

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

/** 取消（当前库或指定库）；没有任务时是空操作。 */
export function cancelCloudDelete(libraryId: number = scopeKey()): void {
  const child = activeProcs.get(libraryId)
  activeProcs.delete(libraryId)
  if (child && !child.killed) killTree(child)
}

export function runCloudDelete(opts: DeleteArgsInput): Promise<CloudDeleteResult> {
  return new Promise((resolve, reject) => {
    const args = buildDeleteArgs(opts)
    // 参数白名单在这里再校验一次：buildDeleteArgs 是唯一的构造入口，这一层是「万一有人绕过它」的兜底
    try {
      assertSafeDeleteArgs(args)
    } catch (err) {
      reject(err as Error)
      return
    }

    let child: ChildProcess
    try {
      child = spawn(config.icloudpdExe, args, {
        // stdin 必须关：PyInstaller 版会尝试读控制台，给管道反而可能挂起
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env: {
          ...process.env,
          // Windows 控制台默认 cp936，文件名带中文时按 utf8 解码会乱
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

    const lines: string[] = []
    const stderrTail: string[] = []
    let stdoutBuf = ''
    let stderrBuf = ''
    let timedOut = false

    const timer = setTimeout(() => {
      timedOut = true
      killTree(child)
    }, DELETE_TIMEOUT_MS)

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBuf += chunk.toString('utf8')
      const parts = stdoutBuf.split('\n')
      stdoutBuf = parts.pop() ?? ''
      for (const part of parts) {
        const text = part.replace(/\r$/, '')
        if (text.trim()) lines.push(text)
      }
    })

    child.stderr?.on('data', (chunk: Buffer) => {
      stderrBuf += chunk.toString('utf8')
      const parts = stderrBuf.split(/\r?\n/)
      stderrBuf = parts.pop() ?? ''
      for (const part of parts) {
        const text = part.trim()
        if (!text) continue
        lines.push(text)
        stderrTail.push(text)
        if (stderrTail.length > TAIL) stderrTail.shift()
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
      if (stdoutBuf.trim()) lines.push(stdoutBuf.trim())
      resolve({ exitCode: code, lines, stderrTail, timedOut })
    })
  })
}
