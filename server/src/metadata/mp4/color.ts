/**
 * 色彩传输特性解析：
 * - 容器层：只从**视频轨**的 stsd/sample entry 下找 `colr`（nclx/nclc），不能拿音轨或其他轨的 colr。
 * - 码流层兜底判断：10-bit HEVC / AV1 / H.264 High10 但容器没写 colr 时，
 *   色彩传输特性可能只写在 SPS/VUI 里；纯 JS 不解析 H.265 码流，因此标记
 *   `colorUncertain=true`，由调用方退 ffprobe 读取，而不是默认当 SDR。
 */
import type { Box } from './box.js'
import { sampleEntryChildren } from './movie.js'

/** 判断 transfer characteristics 码是否为 HDR（PQ = 16，HLG = 18） */
export function isHdrTransfer(code: number | null): boolean {
  return code === 16 || code === 18
}

/**
 * 把 ffprobe 的 color_transfer 名称归一化为是否 HDR。
 * 已知非 HDR / 未知返回 null？这里保持简单：明确 HDR 名称→true；空/unknown→null；其余→false。
 */
export function hdrFromFfprobeName(name: string | null | undefined): boolean | null {
  const s = (name ?? '').trim().toLowerCase()
  if (!s || s === 'unknown' || s === 'reserved') return null
  return s === 'smpte2084' || s === 'arib-std-b67'
}

/** 读一个 `colr` box 的 transfer 特性；ICC（rICC/prof）或解析失败返回 null */
export function readColrTransfer(buf: Buffer, colr: Box): number | null {
  if (colr.bodyStart + 4 > colr.end) return null
  const kind = buf.toString('latin1', colr.bodyStart, colr.bodyStart + 4)
  if (kind !== 'nclx' && kind !== 'nclc') return null
  // nclx: kind(4) + primaries(2) + transfer(2) + matrix(2) + full_range(1)
  // nclc: kind(4) + primaries(2) + transfer(2) + matrix(2)
  if (colr.bodyStart + 10 > colr.end) return null
  return buf.readUInt16BE(colr.bodyStart + 6)
}

/** 读 HEVC hvcC 的 bit_depth_luma_minus8（第 18 字节低 3 位） */
function hevcBitDepth(buf: Buffer, box: Box): number | null {
  if (box.bodyStart + 18 > box.end) return null
  return (buf[box.bodyStart + 17] & 0x07) + 8
}

/** AV1 av1C 的 high_bitdepth 在 flags 字节第 6 位（bit 6） */
function av1BitDepth(buf: Buffer, box: Box): number | null {
  if (box.bodyStart + 3 > box.end) return null
  return buf[box.bodyStart + 2] & 0x40 ? 10 : 8
}

/** H.264 avcC profile_idc：High10(110)、High422(122)、High444(244) 可能为 10-bit+ */
function avcBitDepth(buf: Buffer, box: Box): number | null {
  if (box.bodyStart + 2 > box.end) return null
  const profile = buf[box.bodyStart + 1]
  return profile === 110 || profile === 122 || profile === 244 ? 10 : 8
}

export interface VideoColorInspection {
  colorTransfer: number | null
  colorUncertain: boolean
}

/** 从视频轨 sample entry 读取 colr；无有效 colr 时判断是否为可能 10-bit 的编码 */
export function inspectVideoColor(buf: Buffer, entry: Box | null): VideoColorInspection {
  if (!entry) return { colorTransfer: null, colorUncertain: false }
  const children = sampleEntryChildren(buf, entry)
  for (const child of children) {
    if (child.type !== 'colr') continue
    const transfer = readColrTransfer(buf, child)
    if (transfer != null) return { colorTransfer: transfer, colorUncertain: false }
  }
  const codec = entry.type.toLowerCase()
  let bitDepth: number | null = null
  for (const child of children) {
    if (child.type === 'hvcC') bitDepth = hevcBitDepth(buf, child)
    else if (child.type === 'av1C') bitDepth = av1BitDepth(buf, child)
    else if (child.type === 'avcC') bitDepth = avcBitDepth(buf, child)
  }
  const hdrCapable = ['hvc1', 'hev1', 'dvh1', 'dvhe', 'av01', 'avc1', 'avc3'].includes(codec)
  return {
    colorTransfer: null,
    colorUncertain: hdrCapable && bitDepth != null && bitDepth > 8,
  }
}
