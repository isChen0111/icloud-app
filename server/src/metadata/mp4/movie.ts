/**
 * 电影头（mvhd）与视频轨（tkhd / stsd）解析。
 */
import { readBox, walk, collectChildBoxes, findBox, type Box } from './box.js'
import type { CreationTimeKind } from './types.js'

/** Mac HFS 纪元（1904-01-01）与 Unix 纪元的秒差 */
const MAC_EPOCH_OFFSET = 2_082_844_800
/** 合法年份范围 1990-2100 对应的 Unix 秒 */
const MIN_UNIX_SECONDS = 631_152_000
const MAX_UNIX_SECONDS = 4_102_444_800

export interface MovieHeader {
  duration: number | null
  timescale: number | null
  creationTime: string | null
  creationTimeKind: CreationTimeKind
}

/** 把 Mac 纪元秒数转成 ISO8601，并明确区分「写 0」与「缺失/越界」 */
function macTimeToResult(seconds: bigint | number): {
  creationTime: string | null
  creationTimeKind: CreationTimeKind
} {
  const big = typeof seconds === 'bigint' ? seconds : BigInt(seconds)
  if (big === 0n) return { creationTime: null, creationTimeKind: 'zero' }
  if (big > BigInt(Number.MAX_SAFE_INTEGER)) {
    return { creationTime: null, creationTimeKind: 'invalid' }
  }
  const unix = Number(big) - MAC_EPOCH_OFFSET
  if (unix < MIN_UNIX_SECONDS || unix > MAX_UNIX_SECONDS) {
    return { creationTime: null, creationTimeKind: 'invalid' }
  }
  return { creationTime: new Date(unix * 1000).toISOString(), creationTimeKind: 'value' }
}

/** 解析 moov/mvhd：时长、timescale 与创建时间 */
export function parseMovieHeader(buf: Buffer, box: Box): MovieHeader {
  if (box.bodyStart + 4 > box.end) {
    return { duration: null, timescale: null, creationTime: null, creationTimeKind: 'missing' }
  }
  const v = buf[box.bodyStart]
  const base = box.bodyStart + 4
  if (v === 1) {
    // v1：creation(8) modification(8) timescale(4) duration(8)
    if (base + 28 > box.end) {
      return { duration: null, timescale: null, creationTime: null, creationTimeKind: 'missing' }
    }
    const creation = buf.readBigUInt64BE(base)
    const timescale = buf.readUInt32BE(base + 16)
    const rawDuration = buf.readBigUInt64BE(base + 20)
    const duration =
      timescale > 0 && rawDuration > 0n && rawDuration <= BigInt(Number.MAX_SAFE_INTEGER)
        ? Number(rawDuration) / timescale
        : null
    return { duration, timescale, ...macTimeToResult(creation) }
  }
  if (v === 0) {
    // v0：creation(4) modification(4) timescale(4) duration(4)
    if (base + 16 > box.end) {
      return { duration: null, timescale: null, creationTime: null, creationTimeKind: 'missing' }
    }
    const creation = buf.readUInt32BE(base)
    const timescale = buf.readUInt32BE(base + 8)
    const rawDuration = buf.readUInt32BE(base + 12)
    const duration = timescale > 0 && rawDuration > 0 ? rawDuration / timescale : null
    return { duration, timescale, ...macTimeToResult(creation) }
  }
  return { duration: null, timescale: null, creationTime: null, creationTimeKind: 'missing' }
}

/** 分片 MP4：mvhd 时长为 0 时从 moov/mvex/mehd 取总时长片段数（单位同 mvhd timescale） */
export function parseMehd(buf: Buffer, box: Box): number | null {
  if (box.bodyStart + 4 > box.end) return null
  const v = buf[box.bodyStart]
  if (v === 1) {
    if (box.bodyStart + 12 > box.end) return null
    const n = buf.readBigUInt64BE(box.bodyStart + 4)
    return n > 0n && n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : null
  }
  if (box.bodyStart + 8 > box.end) return null
  const n = buf.readUInt32BE(box.bodyStart + 4)
  return n > 0 ? n : null
}

/** 在 moov 的直接子级里找 mvex/mehd 的总时长（分片 MP4 的兜底） */
export function readFragmentDuration(buf: Buffer, moov: Box, timescale: number | null): number | null {
  if (!timescale || timescale <= 0) return null
  for (const box of walk(buf, moov.bodyStart, moov.end)) {
    if (box.type !== 'mvex') continue
    for (const child of walk(buf, box.bodyStart, box.end)) {
      if (child.type !== 'mehd') continue
      const raw = parseMehd(buf, child)
      if (raw != null) return raw / timescale
    }
  }
  return null
}

export interface TrackHeader {
  width: number | null
  height: number | null
  /** 与 ffprobe displaymatrix 一致的有符号旋转角：0 / -90 / 90 / 180 */
  rotation: number
}

/** 解析 tkhd：显示宽高（16.16 定点）与 matrix 推出的旋转角 */
export function parseTkhd(buf: Buffer, box: Box): TrackHeader {
  if (box.bodyStart + 4 > box.end) return { width: null, height: null, rotation: 0 }
  const v = buf[box.bodyStart]
  // v0: FullBox(4) + creation(4) + mod(4) + trackId(4) + reserved(4) + duration(4)
  //     + reserved(8) + layer/altGroup/volume/reserved(8) → matrix 起于 +40
  // v1: creation/mod/duration 各 8 字节 → matrix 起于 +52
  const matrixOffset = v === 1 ? 52 : 40
  const widthOffset = matrixOffset + 36
  if (box.bodyStart + widthOffset + 8 > box.end) return { width: null, height: null, rotation: 0 }
  const width = buf.readUInt32BE(box.bodyStart + widthOffset) / 65536
  const height = buf.readUInt32BE(box.bodyStart + widthOffset + 4) / 65536
  // matrix 前两个 16.16 定点数决定旋转：90° 时 a=0,b=±1。
  // 采用与 ffprobe displaymatrix 相同的公式和符号：-atan2(b, a) 取整；
  // -180 归一为 180（有的实况视频 matrix 是镜像 a=-1,d=1，ffprobe 也报 -180）。
  const a = buf.readInt32BE(box.bodyStart + matrixOffset) / 65536
  const b = buf.readInt32BE(box.bodyStart + matrixOffset + 4) / 65536
  let rotation = 0
  if (Math.abs(a) > 0.5 || Math.abs(b) > 0.5) {
    rotation = -Math.round((Math.atan2(b, a) * 180) / Math.PI)
  }
  if (rotation === -180) rotation = 180
  rotation = rotation || 0
  const usable = width >= 1 && height >= 1
  return {
    width: usable ? Math.round(width) : null,
    height: usable ? Math.round(height) : null,
    rotation,
  }
}

export interface VideoTrack {
  trak: Box
  width: number
  height: number
  rotation: number
}

/** 在 moov 的 trak 里找到第一个带有效显示宽高的视频轨（音轨的 tkhd 宽高为 0） */
export function findVideoTrack(buf: Buffer, moov: Box): VideoTrack | null {
  for (const box of walk(buf, moov.bodyStart, moov.end)) {
    if (box.type !== 'trak') continue
    const tkhd = findBox(buf, box.bodyStart, box.end, 'tkhd', 3)
    if (!tkhd) continue
    const parsed = parseTkhd(buf, tkhd)
    if (parsed.width != null && parsed.height != null) {
      return { trak: box, width: parsed.width, height: parsed.height, rotation: parsed.rotation }
    }
  }
  return null
}

/** 沿 trak → mdia → minf → stbl → stsd 找视频轨的 sample entry（如 hvc1/avc1） */
export function findVideoSampleEntry(buf: Buffer, trak: Box): Box | null {
  let current = trak
  for (const type of ['mdia', 'minf', 'stbl', 'stsd']) {
    let next: Box | null = null
    for (const child of walk(buf, current.bodyStart, current.end)) {
      if (child.type === type) {
        next = child
        break
      }
    }
    if (!next) return null
    current = next
  }
  // stsd 是 FullBox：version+flags(4) + entry_count(4)，随后是 sample entry box
  if (current.bodyStart + 8 > current.end) return null
  const count = buf.readUInt32BE(current.bodyStart + 4)
  if (count <= 0) return null
  const first = readBox(buf, current.bodyStart + 8, current.end)
  return first
}

/**
 * 读 visual sample entry 的子 box。
 * 固定头 78 字节（从 box body 起点算）：SampleEntry 的 reserved(6)+data_ref(2)，
 * 加 VisualSampleEntry 的 pre_defined/reserved(16)+宽高/分辨率/帧数/compressorname/depth 等(54)。
 */
export function sampleEntryChildren(buf: Buffer, entry: Box): Box[] {
  const childrenStart = entry.bodyStart + 78
  if (childrenStart > entry.end) return []
  const { boxes } = collectChildBoxes(buf, childrenStart, entry.end)
  return boxes
}
