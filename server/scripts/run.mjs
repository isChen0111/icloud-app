/**
 * 启动包装器：在 Node 进程启动前应用硬件自适应线程池预算。
 *
 * 为什么需要单独一层：
 *   - UV_THREADPOOL_SIZE 必须在 libuv 线程池首次初始化之前进入进程环境变量，
 *     在 src/config.ts 或运行时里 `process.env.UV_THREADPOOL_SIZE = ...` 已经太晚；
 *   - 项目同时支持 Windows / macOS / Linux，npm script 里写 `UV_THREADPOOL_SIZE=8 node ...`
 *     在 Windows cmd 下不成立，也不方便按本机核数自动推导；
 *   - 这里只做「读 .env 中是否显式指定 → 否则按可用核数推导」然后 spawn 真正入口。
 *
 * 推导公式与 src/core/resources.ts 的 uvThreadpoolSize 保持一致：
 *   clamp(max(4, 可用核数 * 2), 4, 16)
 * 可用核数优先 os.availableParallelism()（Node 官方推荐），回退 os.cpus().length。
 *
 * 用法：node scripts/run.mjs dev | start | scan [args...] | admin:reset
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const serverRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const mode = process.argv[2] || 'start'
const passthrough = process.argv.slice(3)

function clamp(n, min, max) {
  return Math.max(min, Math.min(max, n))
}

function readUvFromEnvFile() {
  const envPath = path.join(serverRoot, '.env')
  if (!fs.existsSync(envPath)) return null
  try {
    for (const raw of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const line = raw.trim()
      if (!line || line.startsWith('#')) continue
      const m = /^UV_THREADPOOL_SIZE\s*=\s*(\d+)/.exec(line)
      if (m) return Number(m[1])
    }
  } catch {
    // 读不到 .env 按未指定处理
  }
  return null
}

function resolveUvThreadpoolSize() {
  const fromProcess = Number(process.env.UV_THREADPOOL_SIZE)
  if (Number.isFinite(fromProcess) && fromProcess >= 1) return Math.floor(fromProcess)
  const fromFile = readUvFromEnvFile()
  if (fromFile && Number.isFinite(fromFile) && fromFile >= 1) return Math.floor(fromFile)
  let cores = 1
  try {
    const n = os.availableParallelism?.()
    cores = Number.isFinite(n) && n >= 1 ? Math.floor(n) : Math.max(1, os.cpus().length)
  } catch {
    cores = Math.max(1, os.cpus().length)
  }
  return clamp(Math.max(4, cores * 2), 4, 16)
}

const uvSize = resolveUvThreadpoolSize()
const env = { ...process.env, UV_THREADPOOL_SIZE: String(uvSize) }
const tsxCli = path.join(serverRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs')

let args
switch (mode) {
  case 'dev':
    args = [tsxCli, 'watch', '--env-file-if-exists=.env', 'src/index.ts']
    break
  case 'start':
    args = ['--env-file-if-exists=.env', '--import', 'tsx', 'src/index.ts']
    break
  case 'scan':
    args = ['--env-file-if-exists=.env', '--import', 'tsx', 'src/cli-scan.ts', ...passthrough]
    break
  case 'admin:reset':
    args = ['--env-file-if-exists=.env', '--import', 'tsx', 'src/scripts/resetAdminPassword.ts', ...passthrough]
    break
  default:
    console.error(`[run] 未知模式：${mode}（支持 dev / start / scan / admin:reset）`)
    process.exit(2)
}

console.error(`[run] UV_THREADPOOL_SIZE=${uvSize}（可在 .env 或环境变量显式指定覆盖）`)

const child = spawn(process.execPath, args, {
  cwd: serverRoot,
  stdio: 'inherit',
  env,
  windowsHide: true,
})

child.on('error', (err) => {
  console.error(`[run] 启动失败：${err.message}`)
  process.exit(1)
})

child.on('exit', (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal)
    return
  }
  process.exit(code ?? 1)
})

// Ctrl+C / SIGTERM 转发给子进程（Windows 下 Ctrl+C 会由控制台广播，这里额外兜底）
for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK']) {
  try {
    process.on(sig, () => {
      if (!child.killed) child.kill(sig)
    })
  } catch {
    // 平台不支持该信号时忽略
  }
}