/**
 * icloudpd 输出行的「展示层」进度解析（纯函数，可单测）。
 *
 * 边界：这里只负责把 icloudpd 的日志文案翻译成界面提示与「已下载」计数，不承担任何
 * 正确性判断（看门狗看下载目录 `.part` 文件活动，不依赖本文件）。上游改日志格式时，
 * 最坏结果只是提示文案停在上一阶段或计数不更新，下载、登记、收尾都不受影响；
 * 升级 icloudpd 时按升级清单核对一次本文件的正则即可。
 *
 * 实际 1.36.2 行样例（带时间戳与级别前缀，路径过长时被 truncate_middle 截成 `...`）：
 *   2026-12-25 12:30:40 DEBUG    Looking up all photos and videos...
 *   2026-12-25 12:32:18 DEBUG    F:\...\IMG_1026.MOV already exists
 *   2026-12-25 12:32:18 DEBUG    Downloading F:\...\IMG_1025.MOV...
 *   2026-12-25 12:32:18 DEBUG    Resuming downloading of F:\...\IMG_1025.MOV from 23592960
 *   2026-12-25 12:36:00 INFO     Downloaded F:\...\IMG_1025.MOV
 */
export interface SyncProgressCounters {
  /** 本次尝试已核对到的本地已有文件数（仅用于提示） */
  skippedExisting: number
}

export interface SyncProgressEvent {
  message?: string
  /** true 表示一条文件下载完成，由调用方累加 state.downloaded 并写文案 */
  completed?: boolean
}

const LOOKING_UP = /\bLooking up all photos and videos\b/i
const AUTHENTICATING = /\b(?:Processing user|Authenticating\.\.\.)/i
const ALREADY_EXISTS = /\balready exists\s*$/i
const RESUME_DOWNLOAD = /\bResuming downloading of\s+(.+?)\s+from\s+\d+\s*$/i
const DOWNLOADED_FILE = /\bDownloaded\s+[a-z]:[\\/]/i
const DOWNLOAD_SUMMARY = /\bDownloading\s+(?:the first\s+)?[\d,]+\b.+?\bto\s+.+\.\.\.\s*$/i
const DOWNLOADING_FILE = /\bDownloading\s+([a-z]:[\\/].+)$/i

/** 从可能被截断成 `...` 的 Windows 路径里取末段文件名；取不到返回空串 */
export function fileNameFromLogPath(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/^["']|["']$/g, '')
    .replace(/(?:\.\.\.|…)\s*$/, '')
  const seg = cleaned.split(/[\\/]/).pop() ?? ''
  return seg.trim()
}

function formatCount(n: number): string {
  return n.toLocaleString('en-US')
}

/**
 * 解析一行 icloudpd 输出；没有命中任何已识别文案时返回 null。
 * 调用方已经把原始行写入日志缓冲，本函数不修改日志，只更新展示计数与文案。
 */
export function interpretSyncLine(line: string, counters: SyncProgressCounters): SyncProgressEvent | null {
  const text = line.trim()
  if (!text) return null

  if (LOOKING_UP.test(text)) {
    return { message: '正在读取 iCloud 照片列表…' }
  }
  if (AUTHENTICATING.test(text)) {
    return { message: '正在连接 iCloud…' }
  }
  if (ALREADY_EXISTS.test(text)) {
    counters.skippedExisting += 1
    return { message: `正在核对本地已有文件（已跳过 ${formatCount(counters.skippedExisting)} 项）…` }
  }
  if (DOWNLOAD_SUMMARY.test(text)) {
    return { message: '正在核对本地已有文件…' }
  }
  const resume = text.match(RESUME_DOWNLOAD)
  if (resume) {
    const name = fileNameFromLogPath(resume[1]!)
    return { message: name ? `正在继续下载 ${name}…` : '正在继续下载…' }
  }
  if (DOWNLOADED_FILE.test(text)) {
    return { completed: true }
  }
  const downloading = text.match(DOWNLOADING_FILE)
  if (downloading) {
    const name = fileNameFromLogPath(downloading[1]!)
    return { message: name ? `正在下载 ${name}…` : '正在下载…' }
  }
  return null
}
