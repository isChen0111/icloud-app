/**
 * 独立的纯 JS MP4/MOV 容器解析模块（不依赖扫描/数据库/业务层）。
 *
 * 对外主入口：
 *   probeMp4(absPath) → Mp4Probe | null
 *   validateMp4Probe(probe) → Mp4VideoMeta | null
 *   isHdrTransfer(code) / hdrFromFfprobeName(name)
 *
 * 只读 moov（必要时退回顺序读整文件），支持 32/64 位 box、size=0、分片时长兜底；
 * 扫描快路径用它读时长、显示尺寸、creation_time、Apple 拍摄时间、UUID、色彩信息，
 * 遇到 10-bit 无 colr 或容器结构异常时返回可识别的不确定状态，由上层退 ffprobe。
 */
import fs from 'node:fs'
import { readBox, walk, findBySignature, type Box } from './box.js'
import {
  parseMovieHeader,
  parseTkhd,
  readFragmentDuration,
  findVideoTrack,
  findVideoSampleEntry,
} from './movie.js'
import { parseMovieMetadata } from './metadata.js'
import { inspectVideoColor, isHdrTransfer, hdrFromFfprobeName } from './color.js'
import { validateMp4Probe } from './validate.js'
import type { Mp4Probe } from './types.js'

const MAX_MOOV_BYTES = 64 * 1024 * 1024
/** 顶层 box 遍历失败时的整文件签名兜底上限；更大的视频直接交给 ffprobe，避免把 GB 级文件读进内存 */
const MAX_FALLBACK_SCAN_BYTES = 256 * 1024 * 1024

export { isHdrTransfer, hdrFromFfprobeName, validateMp4Probe }
export type { Mp4Probe, Mp4VideoMeta, CreationTimeKind } from './types.js'

async function readExact(fh: fs.promises.FileHandle, offset: number, length: number): Promise<Buffer> {
  const buf = Buffer.alloc(length)
  let read = 0
  while (read < length) {
    const { bytesRead } = await fh.read(buf, read, length - read, offset + read)
    if (bytesRead <= 0) break
    read += bytesRead
  }
  return read === length ? buf : buf.subarray(0, read)
}

/** 顺序读文件，在顶层 box 中找 moov（兼容 64 位长度与 size=0） */
async function findMoovInFile(buf: Buffer): Promise<Box | null> {
  let offset = 0
  while (offset + 8 <= buf.length) {
    const box = readBox(buf, offset, buf.length)
    if (!box) return null
    if (box.type === 'moov') return box
    if (box.end <= offset) return null
    offset = box.end
  }
  return null
}

/** 按文件大小直接读 moov：先在文件头 16 字节读取各顶层 box 头，定位 moov 后精确读它 */
async function loadMoov(absPath: string): Promise<Buffer | null> {
  const fh = await fs.promises.open(absPath, 'r')
  try {
    const stat = await fh.stat()
    const fileSize = stat.size
    if (fileSize < 16) return null
    let offset = 0
    // 只读每个顶层 box 的 16 字节头（覆盖 32/64 位长度），避免把整部大视频读进内存
    while (offset + 8 <= fileSize) {
      const head = await readExact(fh, offset, Math.min(16, fileSize - offset))
      if (head.length < 8) return null
      const size32 = head.readUInt32BE(0)
      const type = head.toString('latin1', 4, 8)
      let headerSize = 8
      let size = size32
      if (size32 === 1) {
        if (head.length < 16) return null
        const big = head.readBigUInt64BE(8)
        if (big > BigInt(Number.MAX_SAFE_INTEGER)) return null
        size = Number(big)
        headerSize = 16
      } else if (size32 === 0) {
        size = fileSize - offset
      }
      if (size < headerSize || offset + size > fileSize) return null
      if (type === 'moov') {
        if (size > MAX_MOOV_BYTES) return null
        return await readExact(fh, offset, size)
      }
      offset += size
    }
    return null
  } finally {
    await fh.close()
  }
}

/** 从已定位的 moov buffer 解析出全部字段（纯函数，tests 可直接使用） */
export function parseMoov(buf: Buffer, moov: Box): Mp4Probe {
  const header: ReturnType<typeof parseMovieHeader> = (() => {
    for (const box of walk(buf, moov.bodyStart, moov.end)) {
      if (box.type === 'mvhd') return parseMovieHeader(buf, box)
    }
    return { duration: null, timescale: null, creationTime: null, creationTimeKind: 'missing' as const }
  })()

  let duration = header.duration
  if (duration == null) {
    duration = readFragmentDuration(buf, moov, header.timescale)
  }

  let width: number | null = null
  let height: number | null = null
  let rotation = 0
  let videoTrak: Box | null = null
  const videoTrack = findVideoTrack(buf, moov)
  if (videoTrack) {
    width = videoTrack.width
    height = videoTrack.height
    rotation = videoTrack.rotation
    videoTrak = videoTrack.trak
  } else {
    // 兼容旧行为：即使没有有效宽高，也尽量读第一个 tkhd 的旋转（用于诊断）
    for (const box of walk(buf, moov.bodyStart, moov.end)) {
      if (box.type !== 'trak') continue
      for (const child of walk(buf, box.bodyStart, box.end)) {
        if (child.type !== 'tkhd') continue
        const parsed = parseTkhd(buf, child)
        rotation = parsed.rotation
        break
      }
      break
    }
  }

  const metadata = parseMovieMetadata(buf, moov)

  let colorTransfer: number | null = null
  let colorUncertain = false
  let videoCodec: string | null = null
  if (videoTrak) {
    const entry = findVideoSampleEntry(buf, videoTrak)
    if (entry) {
      videoCodec = entry.type
      const color = inspectVideoColor(buf, entry)
      colorTransfer = color.colorTransfer
      colorUncertain = color.colorUncertain
    }
  }

  return {
    contentIdentifier: metadata.contentIdentifier,
    duration,
    width,
    height,
    creationTime: header.creationTime,
    creationTimeKind: header.creationTimeKind,
    appleCreationDate: metadata.appleCreationDate,
    rotation,
    colorTransfer,
    colorUncertain,
    videoCodec,
  }
}

export async function probeMp4(absPath: string): Promise<Mp4Probe | null> {
  try {
    const moovBuf = await loadMoov(absPath)
    let probe: Mp4Probe | null = null
    if (moovBuf) {
      const moov = readBox(moovBuf, 0, moovBuf.length)
      if (moov && moov.type === 'moov') probe = parseMoov(moovBuf, moov)
    }
    // 正常文件：按顶层 box 定位 moov 后直接返回，不读整文件。
    if (probe && (probe.width != null || probe.height != null || probe.duration != null)) {
      return probe
    }
    // 少数写出器顶层 box 长度不合法，导致按 size 遍历到不了 moov：
    // 在文件大小上限内顺序读整文件，用 moov 签名兜底，且 moov 自身 size 仍需边界合法。
    const stat = await fs.promises.stat(absPath)
    if (stat.size > MAX_FALLBACK_SCAN_BYTES) return probe
    const whole = await fs.promises.readFile(absPath)
    const loose = findBySignature(whole, 0, whole.length, 'moov')
    if (loose) return parseMoov(whole, loose)
    return probe
  } catch {
    return null
  }
}
