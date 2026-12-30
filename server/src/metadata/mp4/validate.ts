/**
 * L1 数据校验：把 probeMp4 的原始结果映射成 VideoMeta 兼容对象。
 *
 * 只有 contentIdentifier 形态错（说明 meta/keys/ilst 解析错位，会静默配对错实况）
 * 才让整份结果作废返回 null；其余字段越界只置 null，不整文件判失败。
 */
import { isHdrTransfer } from './color.js'
import type { Mp4Probe, Mp4VideoMeta } from './types.js'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MAX_DURATION_SECONDS = 24 * 3600

export function validateMp4Probe(p: Mp4Probe): Mp4VideoMeta | null {
  if (p.contentIdentifier != null && !UUID_RE.test(p.contentIdentifier)) return null

  const width = p.width != null && p.width > 0 && p.width < 100000 ? p.width : null
  const height = p.height != null && p.height > 0 && p.height < 100000 ? p.height : null
  const duration =
    p.duration != null && p.duration >= 0 && p.duration <= MAX_DURATION_SECONDS ? p.duration : null

  let creationTime = p.creationTime
  let creationTimeKind = p.creationTimeKind
  if (creationTime != null) {
    const year = Number(creationTime.slice(0, 4))
    if (!Number.isFinite(year) || year < 1990 || year > new Date().getFullYear() + 1) {
      creationTime = null
      creationTimeKind = 'invalid'
    }
  }

  let appleCreationDate = p.appleCreationDate ?? null
  if (appleCreationDate != null) {
    const d = new Date(appleCreationDate.replace(/([+-]\d{2})(\d{2})$/, '$1:$2'))
    const year = d.getUTCFullYear()
    if (Number.isNaN(d.getTime()) || year < 1980 || year > new Date().getFullYear() + 1) {
      appleCreationDate = null
    }
  }

  return {
    duration,
    width,
    height,
    creationTime,
    creationTimeKind,
    appleCreationDate,
    contentIdentifier: p.contentIdentifier,
    // colorUncertain 表示码流色彩未知，不能断言是 SDR；交给上层退 ffprobe
    hdr: p.colorUncertain ? null : isHdrTransfer(p.colorTransfer),
  }
}
