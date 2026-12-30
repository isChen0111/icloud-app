/**
 * FFmpeg / FFprobe 子进程封装。
 *
 * 优先使用显式环境变量；否则从 FFMPEG_DIR（默认 vendor/ffmpeg）
 * 查找同目录的 ffmpeg 与 ffprobe。参数以数组传给 spawn，不经过 shell。
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { config } from './config.js'
import { createLogger } from './core/logger.js'

const log = createLogger('ffmpeg')

interface FfprobeCropSideData {
  side_data_type?: string
  crop_top?: number
  crop_bottom?: number
  crop_left?: number
  crop_right?: number
}

interface FfprobeStream {
  codec_type?: string
  codec_name?: string
  width?: number
  height?: number
  bit_rate?: number | string
  color_transfer?: string
  side_data_list?: FfprobeCropSideData[]
}

interface FfprobeFormat {
  duration?: number | string
  bit_rate?: number | string
  tags?: Record<string, string | undefined>
}

interface FfprobeResult {
  streams?: FfprobeStream[]
  format?: FfprobeFormat
}

function findToolPair(directory: string): { ffmpegPath: string; ffprobePath: string } | null {
  if (!fs.existsSync(directory)) return null

  const entries = fs.readdirSync(directory, { withFileTypes: true })
  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name)
    if (entry.isDirectory()) {
      const nested = findToolPair(fullPath)
      if (nested) return nested
      continue
    }

    if (entry.isFile() && /^ffmpeg(?:\.exe)?$/i.test(entry.name)) {
      const ffprobeName = process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe'
      const ffprobePath = path.join(directory, ffprobeName)
      if (fs.existsSync(ffprobePath) && fs.statSync(ffprobePath).isFile()) {
        return { ffmpegPath: fullPath, ffprobePath }
      }
    }
  }
  return null
}

function resolveToolPaths(): { ffmpegPath: string; ffprobePath: string } {
  const ffmpegPath = process.env.FFMPEG_PATH
  const ffprobePath = process.env.FFPROBE_PATH

  if (ffmpegPath || ffprobePath) {
    const inferredFfmpeg =
      ffmpegPath ??
      (ffprobePath
        ? path.join(path.dirname(ffprobePath), process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')
        : '')
    const inferredFfprobe =
      ffprobePath ??
      (ffmpegPath
        ? path.join(path.dirname(ffmpegPath), process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe')
        : '')
    if (
      inferredFfmpeg &&
      inferredFfprobe &&
      fs.existsSync(inferredFfmpeg) &&
      fs.statSync(inferredFfmpeg).isFile() &&
      fs.existsSync(inferredFfprobe) &&
      fs.statSync(inferredFfprobe).isFile()
    ) {
      return { ffmpegPath: inferredFfmpeg, ffprobePath: inferredFfprobe }
    }
    throw new Error(
      'FFMPEG_PATH / FFPROBE_PATH must point to existing executable files (or sibling executables).',
    )
  }

  const pair = findToolPair(config.ffmpegDir)
  if (pair) return pair
  throw new Error(
    `FFmpeg tools not found under "${config.ffmpegDir}". Install vendor binaries or set FFMPEG_PATH and FFPROBE_PATH.`,
  )
}

// P2-11：模块加载期不解析工具路径——找不到 ffmpeg 时抛错会发生在 import 阶段，
// 那时 main().catch 还没接管，进程直接崩且无任何日志。改为惰性解析：
// 首次真正调用 runFfmpeg/ffprobeJson 时才 throw，错误进入调用方 catch（可提示/降级）。
let tools: { ffmpegPath: string; ffprobePath: string } | null = null
function getTools(): { ffmpegPath: string; ffprobePath: string } {
  if (!tools) tools = resolveToolPaths()
  return tools
}

/** Windows：进程因找不到依赖 DLL 而启动失败的退出码（STATUS_DLL_NOT_FOUND） */
const STATUS_DLL_NOT_FOUND = 0xc0000135

/**
 * 把非零退出码翻译成能直接照着办的原因；无对应时返回 null。
 *
 * 只认一种：0xC0000135。lgpl-shared 的 ffmpeg.exe 是动态链接的，靠同目录的
 * avcodec-63.dll 等文件；解压或分发时只拷了 exe，进程会在启动瞬间退出，
 * stderr 一片空白，界面上只剩一个莫名其妙的数字（缩略图全部失败、原因看不出）。
 * 导出供单测直接验证翻译结果。
 */
export function explainExitCode(code: number | null): string | null {
  // Node 在 Windows 上报 32 位无符号值，部分版本会转成有符号，两种都认
  if (code === STATUS_DLL_NOT_FOUND || code === STATUS_DLL_NOT_FOUND - 0x100000000) {
    return '无法启动（0xC0000135 找不到依赖的 DLL）：ffmpeg/ffprobe 若是 shared 构建，压缩包里的 avcodec-*.dll、avformat-*.dll、avutil-*.dll 等必须与 exe 放在同一目录，只拷 exe 不行。'
  }
  return null
}

/**
 * 启动自检：跑一次 `ffmpeg -hide_banner -version`，确认这个二进制在本机真的能起。
 *
 * 为什么不只校验文件存在：`resolveToolPaths` 只 stat 得到 exe 在。缺 DLL、
 * 架构不对、解压出的文件半截损坏，都要等到第一次抽帧才暴露，而那时错误
 * 混在「缩略图生成失败」里，看不出根因。这里提前跑一次，把版本或原因直接写进启动日志。
 *
 * 不抛、不阻塞：失败只 warn 一行（含处置建议），缩略图链路届时按惯例降级。
 */
export async function probeFfmpeg(): Promise<void> {
  try {
    const text = await runProcess(getTools().ffmpegPath, ['-hide_banner', '-version'], {
      collectStdout: true,
      timeoutMs: 15_000,
    })
    // 首行形如 "ffmpeg version N-129609-g8538c65284-20261206 Copyright (c) ..."
    const first = text.split('\n')[0]?.trim()
    log.info(`[ffmpeg] 自检通过${first ? `：${first}` : ''}`)
  } catch (error) {
    // 失败时把「用的是哪个二进制」也打出来：FFMPEG_PATH 指错、vendor 里有两份构建时，
    // 只看到「exited with code 5」完全没法判断到底跑的是哪一个。
    log.warn(`[ffmpeg] 自检失败（${describeBinary()}）：${(error as Error).message}`)
  }
}

/** 自检失败时用于定位：当前解析到的 ffmpeg 路径（解析失败则说明原因） */
function describeBinary(): string {
  try {
    return getTools().ffmpegPath
  } catch (error) {
    return `解析失败: ${(error as Error).message}`
  }
}

export interface RunProcessOptions {
  /** 是否收集 stdout（ffprobe -of json 需要；ffmpeg 输出不收集） */
  collectStdout?: boolean
  /**
   * 子进程超时（毫秒，修复审查 F-07）：到点 kill 并等待 close 后才 reject，
   * 防止 ffmpeg/ffprobe 卡死（损坏文件/网络盘挂起）时 Promise 永不结束、
   * 任务永久占住队列槽位。错误信息带 "timed out ... and was killed" + stderr 尾部。
   */
  timeoutMs: number
  /**
   * 超时/失败时附加的「在哪个文件上出的问题」。
   *
   * 为什么需要：`[ffmpeg] ffprobe.exe 超过 5000ms 未退出，已 kill` 这条告警在首扫时
   * 会连着刷十几条，但**不带文件名**——同一批里有几百个 `*_HEVC.MOV`，看到日志的人
   * 无法知道是哪几个卡住，只能整库重扫去猜。ffprobe 的调用点本来就知道路径，
   * 顺手带进来，日志就能直接指到文件。
   */
  label?: string
  /**
   * stdout 累积上限（字节）。超出即 kill 子进程并 reject，错误信息带「输出超过上限」。
   *
   * 用途：无损帧管道（PAM/rawvideo）的 buffer 大小只由图像像素数决定，无法在解码前预知。
   * 普通 12MP 手机照片约 36MB 尚可接受，但全景图（14312×3628）一张 155MB，8 路并发就是 1.2GB，
   * 有 OOM 风险。设上限让这类超大同图主动失败、由调用方回落「落盘 PNG」的慢路径。
   * 不设则保持原行为（不限）。
   */
  maxStdoutBytes?: number
}

/**
 * 通用子进程运行（导出供单元测试直接验证超时/kill 逻辑；生产由 runFfmpeg/ffprobeJson 使用）。
 * 返回原始 stdout 字节，失败/超时 reject 并附 stderr 尾部。
 *
 * 为什么返回 Buffer 而不是 string：缩略图流水线需要把 ffmpeg 解出来的帧直接喂给 sharp
 * （`-f image2pipe`），走字符串会按 utf8 解码、二进制内容当场损坏。
 */
export function runProcessBuffer(
  binaryPath: string,
  args: string[],
  options: RunProcessOptions,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(binaryPath, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    const stdout: Buffer[] = []
    let stdoutBytes = 0
    /** stdout 超上限：已 kill，close 时按「输出过大」reject，调用方据此回落 */
    let oversize = false
    let stderrTail: Buffer<ArrayBufferLike> = Buffer.alloc(0)
    // settled 防双 settle：error/close 只允许一次生效；timedOut 区分「超时被杀」与「正常非零退出」
    let settled = false
    let timedOut = false

    child.stdout.on('data', (chunk: Buffer) => {
      if (!options.collectStdout) return
      if (oversize) return // 已决定放弃，不再累积（kill 生效前可能还有残留块）
      const limit = options.maxStdoutBytes
      if (limit != null && stdoutBytes + chunk.length > limit) {
        oversize = true
        child.kill() // 防止继续产生无用的几百 MB 数据
        return
      }
      stdoutBytes += chunk.length
      stdout.push(chunk)
    })
    child.stderr.on('data', (chunk: Buffer) => {
      const maxStderrBytes = 8 * 1024
      if (chunk.length >= maxStderrBytes) {
        stderrTail = chunk.subarray(-maxStderrBytes)
      } else {
        const combined = Buffer.concat([stderrTail, chunk])
        stderrTail = combined.subarray(Math.max(0, combined.length - maxStderrBytes))
      }
    })

    const timer = setTimeout(() => {
      if (settled) return
      timedOut = true
      log.warn(
        `[ffmpeg] ${path.basename(binaryPath)} 超过 ${options.timeoutMs}ms 未退出，已 kill（防止卡死占槽）${
          options.label ? ` — ${options.label}` : ''
        }`,
      )
      child.kill() // Windows 下即强制终止；close 事件随后触发，由 close 统一 settle
    }, options.timeoutMs)

    child.on('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(new Error(`Failed to start ${path.basename(binaryPath)}: ${error.message}`))
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const detail = stderrTail.toString('utf8').trim()
      if (timedOut) {
        reject(
          new Error(
            `${path.basename(binaryPath)} timed out after ${options.timeoutMs}ms and was killed${
              options.label ? ` [${options.label}]` : ''
            }${detail ? `: ${detail}` : ''}`,
          ),
        )
        return
      }
      if (oversize) {
        reject(
          new Error(
            `${path.basename(binaryPath)} 输出超过上限 ${options.maxStdoutBytes} 字节，已 kill（防止大图撑爆内存）`,
          ),
        )
        return
      }
      if (code === 0) {
        resolve(Buffer.concat(stdout))
        return
      }
      // 缺依赖 DLL 这类「压根没起来」的退出码单独翻译：stderr 是空的，
      // 只留一个数字，在「缩略图生成失败」的列表里完全看不出根因。
      const explained = explainExitCode(code)
      if (explained) {
        reject(new Error(`${path.basename(binaryPath)} ${explained}`))
        return
      }
      reject(new Error(`${path.basename(binaryPath)} exited with code ${code}${detail ? `: ${detail}` : ''}`))
    })
  })
}

/** 文本版包装：ffprobe JSON 等需要字符串的调用方沿用它，行为与旧实现一致。 */
export async function runProcess(
  binaryPath: string,
  args: string[],
  options: RunProcessOptions,
): Promise<string> {
  const output = await runProcessBuffer(binaryPath, args, options)
  return output.toString('utf8')
}

/** 执行 FFmpeg 命令；args 不应包含可执行文件本身。超时由 config.ffmpegTimeoutMs 控制（F-07）。 */
export async function runFfmpeg(args: string[]): Promise<void> {
  await runProcess(getTools().ffmpegPath, args, { timeoutMs: config.ffmpegTimeoutMs })
}

/**
 * 执行 FFmpeg 并把 stdout 收成 Buffer（`-f image2pipe` 场景）。
 * 超时同样由 config.ffmpegTimeoutMs 控制。
 */
export async function runFfmpegToBuffer(
  args: string[],
  options: { maxBytes?: number } = {},
): Promise<Buffer> {
  return runProcessBuffer(getTools().ffmpegPath, args, {
    collectStdout: true,
    timeoutMs: config.ffmpegTimeoutMs,
    maxStdoutBytes: options.maxBytes,
  })
}

/** 读取 FFprobe JSON 元数据。超时由 config.ffprobeTimeoutMs 控制（F-07）。 */
export async function ffprobeJson(filePath: string): Promise<FfprobeResult> {
  const output = await runProcess(
    getTools().ffprobePath,
    ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', filePath],
    { collectStdout: true, timeoutMs: config.ffprobeTimeoutMs, label: filePath },
  )
  try {
    return JSON.parse(output) as FfprobeResult
  } catch (error) {
    throw new Error(`FFprobe returned invalid JSON for "${filePath}": ${(error as Error).message}`)
  }
}
