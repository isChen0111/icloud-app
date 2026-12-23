/**
 * 共享 ExifTool 常驻进程
 *
 * 图片元数据读取、实况 UUID 读取、JPEG 日期补写共用同一个 `ExifTool` 实例：
 *   - exiftool-vendored 是 exiftool 的长期子进程封装，首调用约 200~400ms，之后每次读写走 RPC；
 *   - 一个实例只能有一个所有者，另起一个实例就会多一个常驻子进程，退出时还容易漏关；
 *   - 读取（扫描/信息面板）和写入（导入补写）共用队列，调用方的并发由扫描/导入调度器控制，
 *     这里保持 maxProcs: 1，避免后台扫描和导入补写抢磁盘与额外内存。
 *
 * 为什么图片元数据统一走 ExifTool：
 *   - exifr 7.1.3 对 52 字节 ftyp 的新 iPhone HEIC 直接拒识（#138），且解析异常会泄漏
 *     FileHandle，Node 26 下会升级为进程级致命错误（#111）；
 *   - ExifTool 对 HEIC/JPEG 等格式的标签覆盖完整，实测能读出拍摄时间、宽高、方向、GPS、
 *     相机/镜头参数和实况 ContentIdentifier。
 */
import { ExifTool } from 'exiftool-vendored'
import path from 'node:path'
import { createLogger } from '../core/logger.js'

const log = createLogger('exiftool')

/** 单次读写超时：大图/新 HEIC 留足余量，避免单个坏文件卡死队列 */
const TOOL_OPTIONS = { taskTimeoutMillis: 60_000, maxProcs: 1 }

let tool: ExifTool | null = null

/** 懒加载共享常驻进程（首调用约 200~400ms，之后每文件一次 RPC） */
export function getExifTool(): ExifTool {
  if (!tool) tool = new ExifTool(TOOL_OPTIONS)
  return tool
}

/** 关闭常驻进程：测试 after 与服务退出时调用，否则进程不退出 */
export async function closeExifTool(): Promise<void> {
  if (!tool) return
  const t = tool
  tool = null
  await t.end()
}

/** exiftool 是否可用（二进制缺失/被杀软拦截时为 false，调用方据此整体降级） */
export async function isExifToolAvailable(): Promise<boolean> {
  try {
    await getExifTool().version()
    return true
  } catch (err) {
    log.warn('[exif] exiftool 不可用，本轮跳过图片元数据读取/补写:', (err as Error).message)
    return false
  }
}

/**
 * 读取实况内容标识（只读，HEIC/JPEG/MOV 通用）。
 *
 * 实况照片的静止帧与配对视频共享同一个 UUID：静止帧写在 Apple MakerNote 0x0011，
 * 视频写在 `com.apple.quicktime.content.identifier`。exiftool 对两边都报成
 * `ContentIdentifier` 这一个标签名（2026-11-04 实测）。
 *
 * 为什么视频兜底也用它而不是再跑一次 ffprobe：
 *   独立视频的 UUID 从 ffprobe 输出白拿；只有 ffprobe 失败时才退到这里，
 *   一次单标签读取即可保住实况配对。
 *
 * 失败（文件损坏 / exiftool 不可用 / 非媒体文件）一律返回 null，由调用方降级为
 * 文件名配对——配对是「有则更好」的信息，不能因为它让整轮扫描失败。
 */
export async function readContentIdentifier(absPath: string): Promise<string | null> {
  try {
    const tags = (await getExifTool().read(absPath, ['-ContentIdentifier'])) as unknown as {
      ContentIdentifier?: unknown
    }
    const v = tags.ContentIdentifier
    return typeof v === 'string' && v.trim() ? v.trim() : null
  } catch (err) {
    log.warn(`[exif] 读取内容标识失败（按缺失处理）: ${path.basename(absPath)}`, (err as Error).message)
    return null
  }
}
