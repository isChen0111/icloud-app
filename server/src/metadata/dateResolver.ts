/**
 * 统一日期解析器（Phase 1）
 *
 * 所有入口（扫描 / 本机导入 / 上传导入 / 信息面板）都走这里，输出同一套语义：
 *   - takenAtUtc   绝对时刻（UTC ISO8601，可跨时区排序）
 *   - takenAtLocal 库/运行机器本地时区的壁钟时间 + 偏移（用于展示、按月分组、归档目录）
 *   - 来源 / 置信度 / 精度 / 原始值
 *
 * 用户确认口径（2026-12-17）：保留 icloudpd 的 --set-exif-datetime，默认以运行机器本地时区
 * 作为日期展示与计算口径；若部署在海外时区机器，中国拍摄的照片会按机器时区换算，属已知限制。
 */
import fs from 'node:fs'
import path from 'node:path'
import { toLocalIso } from '../utils/date.js'
import type { ImageMeta, VideoMeta } from './index.js'

export type DateSource =
  | 'exif-datetime'
  | 'exif-icloudpd-patched'
  | 'exif-create'
  | 'video-apple-creation'
  | 'video-creation'
  | 'live-pair-video'
  | 'icloudpd-asset-date'
  | 'directory-mtime'
  | 'mtime'
  | 'mtime-upload-fallback'
  | 'legacy'

export type DateConfidence = 'high' | 'medium' | 'low'
export type DatePrecision = 'second' | 'subsecond' | 'day'
export type TzSource = 'exif-offset' | 'apple-offset' | 'library-machine' | 'assumed-machine' | 'legacy' | 'unknown'

export interface DateResolution {
  takenAtUtc: string
  takenAtLocal: string
  /** 展示/计算口径（运行机器/库本地时区）的偏移分钟数，东八区 = 480 */
  tzOffsetMinutes: number
  tzSource: TzSource
  dateSource: DateSource
  dateConfidence: DateConfidence
  datePrecision: DatePrecision
  dateRaw: string | null
  /** 是否允许把该日期补写进 JPEG EXIF（上传时刻兜底禁止固化） */
  canPatchExif: boolean
}

export interface ExifRawDates {
  dateTimeOriginal: string | null
  createDate: string | null
  modifyDate: string | null
  offsetTimeOriginal: string | null
  offsetTimeDigitized: string | null
  subSecTimeOriginal: string | null
  subSecTimeDigitized: string | null
}

interface DateParts {
  y: number
  mo: number
  d: number
  h: number
  mi: number
  s: number
  ms: number
}

const pad = (n: number, len = 2): string => String(n).padStart(len, '0')

/** 真实日历校验 + 哨兵过滤（0000 / 1904 / 1970-01-01 / 1980-01-01 零点视为未写入） */
export function isValidDateParts(p: DateParts): boolean {
  if (![p.y, p.mo, p.d, p.h, p.mi, p.s].every(Number.isInteger)) return false
  if (p.y < 1980 || p.y > new Date().getFullYear() + 1) return false
  if (p.mo < 1 || p.mo > 12 || p.d < 1 || p.d > 31) return false
  if (p.h < 0 || p.h > 23 || p.mi < 0 || p.mi > 59 || p.s < 0 || p.s > 59) return false
  if (p.ms < 0 || p.ms > 999) return false
  const check = new Date(Date.UTC(p.y, p.mo - 1, p.d))
  if (check.getUTCFullYear() !== p.y || check.getUTCMonth() !== p.mo - 1 || check.getUTCDate() !== p.d) {
    return false
  }
  // 相机/工具把未初始化时间写成 epoch 哨兵或 1980 零点
  if (p.y <= 1970) return false
  if (p.y === 1980 && p.mo === 1 && p.d === 1 && p.h === 0 && p.mi === 0 && p.s === 0) return false
  return true
}

/** 解析 EXIF 原始时间字符串 `YYYY:MM:DD HH:MM:SS`（也接受 `-` 分隔与 `T` 分隔） */
export function parseExifDateTime(raw: unknown): DateParts | null {
  if (raw == null) return null
  const s = String(raw).trim()
  if (!s) return null
  const m = s.match(/^(\d{4})[:\-/](\d{2})[:\-/](\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?$/)
  if (!m) return null
  let ms = 0
  if (m[7]) ms = Number(m[7].slice(0, 3).padEnd(3, '0'))
  const parts: DateParts = {
    y: Number(m[1]),
    mo: Number(m[2]),
    d: Number(m[3]),
    h: Number(m[4]),
    mi: Number(m[5]),
    s: Number(m[6]),
    ms,
  }
  return isValidDateParts(parts) ? parts : null
}

/** 解析时区偏移字符串（+08:00 / +0800 / -05:30 / Z）→ 东为正的分钟数 */
export function parseOffsetMinutes(raw: unknown): number | null {
  if (raw == null) return null
  const s = String(raw).trim()
  if (!s) return null
  if (s === 'Z' || s === 'z') return 0
  const m = s.match(/^([+-])(\d{2}):?(\d{2})$/)
  if (!m) return null
  const h = Number(m[2])
  const mi = Number(m[3])
  if (h > 14 || mi > 59) return null
  const total = h * 60 + mi
  return m[1] === '-' ? -total : total
}

/** UTC 毫秒 + 解析元数据 → 标准 DateResolution（本地壁钟按运行机器时区输出） */
export function makeResolution(
  ms: number,
  meta: {
    dateSource: DateSource
    dateConfidence: DateConfidence
    datePrecision: DatePrecision
    tzSource: TzSource
    dateRaw: string | null
    canPatchExif?: boolean
  },
): DateResolution | null {
  if (!Number.isFinite(ms)) return null
  const d = new Date(ms)
  if (Number.isNaN(d.getTime())) return null
  const local = toLocalIso(d)
  if (!local) return null
  // 哨兵过滤：拒绝 1970/1904/0000 等未初始化时间与明显越界年份
  if (d.getUTCFullYear() < 1980 || d.getUTCFullYear() > new Date().getFullYear() + 1) return null
  const utcIso = new Date(Math.floor(ms)).toISOString()
  return {
    takenAtUtc: utcIso,
    takenAtLocal: local,
    tzOffsetMinutes: -d.getTimezoneOffset(),
    tzSource: meta.tzSource,
    dateSource: meta.dateSource,
    dateConfidence: meta.dateConfidence,
    datePrecision: meta.datePrecision,
    dateRaw: meta.dateRaw,
    canPatchExif: meta.canPatchExif ?? false,
  }
}

function partsToUtcMs(p: DateParts, offsetMinutes: number): number {
  return Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s, p.ms) - offsetMinutes * 60_000
}

function partsToLocalMs(p: DateParts): number {
  return new Date(p.y, p.mo - 1, p.d, p.h, p.mi, p.s, p.ms).getTime()
}

/** 目录 YYYY/MM/DD → 本地零点 DateResolution（仅内部兜底用，不直接对外） */
export function parseTrustedDirParts(relPath: string): { y: number; mo: number; d: number } | null {
  const normalized = relPath.replace(/\\/g, '/')
  const m = normalized.match(/(?:^|\/)(\d{4})\/(\d{2})\/(\d{2})\//)
  if (!m) return null
  const parts = { y: Number(m[1]), mo: Number(m[2]), d: Number(m[3]) }
  if (!isValidDateParts({ ...parts, h: 0, mi: 0, s: 0, ms: 0 })) return null
  return parts
}

export function isTrustedDateRelPath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/')
  return normalized.startsWith('icloud/') || normalized.startsWith('import/')
}

function comparable(raw: string | null): string | null {
  const p = parseExifDateTime(raw)
  if (!p) return null
  return `${p.y}-${pad(p.mo)}-${pad(p.d)} ${pad(p.h)}:${pad(p.mi)}:${pad(p.s)}`
}

/** 判断是不是 icloudpd --set-exif-datetime 补写的 JPEG（无 OffsetTimeOriginal、三时间一致、与目录/mtime 同秒） */
export function isIcloudpdPatchedExif(
  relPath: string,
  raw: ExifRawDates,
  mtimeMs: number | null,
): boolean {
  const normalized = relPath.replace(/\\/g, '/')
  if (!normalized.startsWith('icloud/')) return false
  const ext = path.extname(normalized).toLowerCase()
  if (ext !== '.jpg' && ext !== '.jpeg') return false
  if (raw.offsetTimeOriginal || raw.offsetTimeDigitized) return false
  const o = comparable(raw.dateTimeOriginal)
  const c = comparable(raw.createDate)
  const m = comparable(raw.modifyDate)
  if (!o || !c || !m) return false
  if (o !== c || c !== m) return false
  const parts = parseExifDateTime(raw.dateTimeOriginal)
  if (!parts) return false
  const dir = parseTrustedDirParts(normalized)
  if (dir) {
    if (parts.y !== dir.y || parts.mo !== dir.mo || parts.d !== dir.d) return false
    if (mtimeMs != null) {
      const localDate = toLocalIso(new Date(mtimeMs))?.slice(0, 10)
      const dirDate = `${dir.y}-${pad(dir.mo)}-${pad(dir.d)}`
      if (localDate !== dirDate) return false
    }
  }
  if (mtimeMs != null) {
    const exifMs = partsToLocalMs(parts)
    if (Math.abs(exifMs - mtimeMs) > 2000) return false
  }
  return true
}

/** 从 ImageMeta 解析 EXIF 日期（DateTimeOriginal → CreateDate） */
export function resolveFromImageMeta(
  im: ImageMeta,
  opts: { relPath?: string; mtimeMs?: number | null } = {},
): DateResolution | null {
  const raw: ExifRawDates = im.dateRaw ?? {
    dateTimeOriginal: null,
    createDate: null,
    modifyDate: null,
    offsetTimeOriginal: null,
    offsetTimeDigitized: null,
    subSecTimeOriginal: null,
    subSecTimeDigitized: null,
  }
  const patched = opts.relPath
    ? isIcloudpdPatchedExif(opts.relPath, raw, opts.mtimeMs ?? null)
    : false

  const candidates: { rawTime: string | null; rawOffset: string | null; rawSub: string | null; kind: 'datetime' | 'create' }[] = [
    {
      rawTime: raw.dateTimeOriginal,
      rawOffset: raw.offsetTimeOriginal ?? raw.offsetTimeDigitized,
      rawSub: raw.subSecTimeOriginal ?? raw.subSecTimeDigitized,
      kind: 'datetime',
    },
    {
      rawTime: raw.createDate,
      rawOffset: raw.offsetTimeDigitized ?? raw.offsetTimeOriginal,
      rawSub: raw.subSecTimeDigitized ?? raw.subSecTimeOriginal,
      kind: 'create',
    },
  ]
  for (const cand of candidates) {
    const parts = parseExifDateTime(cand.rawTime)
    if (!parts) continue
    if (cand.rawSub && /^\d+$/.test(cand.rawSub.trim())) {
      parts.ms = Number(cand.rawSub.trim().slice(0, 3).padEnd(3, '0'))
    }
    const offsetMin = parseOffsetMinutes(cand.rawOffset)
    const hasSub = !!cand.rawSub && /^\d+$/.test(cand.rawSub.trim())
    const precision: DatePrecision = hasSub ? 'subsecond' : 'second'
    // 有偏移：先还原绝对时刻，再按运行机器时区展示
    const ms = offsetMin != null ? partsToUtcMs(parts, offsetMin) : partsToLocalMs(parts)

    if (patched && cand.kind === 'datetime') {
      const res = makeResolution(ms, {
        dateSource: 'exif-icloudpd-patched',
        dateConfidence: 'medium',
        datePrecision: 'second',
        tzSource: 'assumed-machine',
        dateRaw: cand.rawTime,
        canPatchExif: false,
      })
      if (res) return res
      continue
    }

    const res = makeResolution(ms, {
      dateSource: cand.kind === 'datetime' ? 'exif-datetime' : 'exif-create',
      dateConfidence: cand.kind === 'datetime' ? 'high' : 'medium',
      datePrecision: precision,
      tzSource: offsetMin != null ? 'exif-offset' : 'assumed-machine',
      dateRaw: cand.rawTime,
      // 已有 DateTimeOriginal 无需补；CreateDate 可补 0x9003；本地/icloud 原始 EXIF 不重写
      canPatchExif: cand.kind === 'create' && !patched,
    })
    if (res) return res
  }
  return null
}

/** 解析 Apple QuickTime creationdate 字符串（如 2022-11-25T14:20:31+0800 / ...Z） */
export function parseIsoWithOffset(raw: unknown): { ms: number; offsetMin: number | null } | null {
  if (raw == null) return null
  const s = String(raw).trim()
  if (!s) return null
  const m = s.match(
    /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?\s*(Z|[+-]\d{2}:?\d{2})?$/i,
  )
  if (!m) return null
  const parts: DateParts = {
    y: Number(m[1]),
    mo: Number(m[2]),
    d: Number(m[3]),
    h: Number(m[4]),
    mi: Number(m[5]),
    s: Number(m[6]),
    ms: m[7] ? Number(m[7].slice(0, 3).padEnd(3, '0')) : 0,
  }
  if (!isValidDateParts(parts)) return null
  const offsetMin = m[8] ? parseOffsetMinutes(m[8]) : null
  if (m[8] && offsetMin == null) return null
  const ms = offsetMin != null ? partsToUtcMs(parts, offsetMin) : partsToLocalMs(parts)
  return { ms, offsetMin }
}

/** 从视频元数据解析（Apple Keys creationdate 优先，其次容器 creation_time） */
export function resolveFromVideoMeta(vm: VideoMeta): DateResolution | null {
  const appleRaw = (vm as VideoMeta & { appleCreationDate?: string | null }).appleCreationDate ?? null
  if (appleRaw) {
    const parsed = parseIsoWithOffset(appleRaw)
    if (parsed) {
      const res = makeResolution(parsed.ms, {
        dateSource: 'video-apple-creation',
        dateConfidence: 'high',
        datePrecision: 'second',
        tzSource: parsed.offsetMin != null ? 'apple-offset' : 'assumed-machine',
        dateRaw: appleRaw,
        canPatchExif: false,
      })
      if (res) return res
    }
  }
  if (vm.creationTime) {
    const parsed = parseIsoWithOffset(vm.creationTime)
    if (parsed) {
      const res = makeResolution(parsed.ms, {
        dateSource: 'video-creation',
        dateConfidence: 'medium',
        datePrecision: 'second',
        tzSource: parsed.offsetMin != null ? 'library-machine' : 'assumed-machine',
        dateRaw: vm.creationTime,
        canPatchExif: false,
      })
      if (res) return res
    }
  }
  return null
}

export interface FallbackOptions {
  relPath?: string | null
  mtimeMs?: number | null
  uploadMtimeTrusted?: boolean
}

/**
 * 兜底链：可信目录 + mtime 印证 → mtime → 上传时刻兜底。
 * 1970/01/01 等哨兵值一律拒绝（icloudpd 缺失 assetDate 会回落 epoch 0）。
 */
export function resolveFallbackDate(opts: FallbackOptions): DateResolution | null {
  const rel = opts.relPath ?? null
  const mtimeMs = opts.mtimeMs ?? null
  const uploadTrusted = opts.uploadMtimeTrusted

  const mtimeRes =
    mtimeMs != null && Number.isFinite(mtimeMs)
      ? makeResolution(mtimeMs, {
          dateSource: uploadTrusted === false ? 'mtime-upload-fallback' : 'mtime',
          dateConfidence: 'low',
          datePrecision: 'second',
          tzSource: uploadTrusted === false ? 'unknown' : 'library-machine',
          dateRaw: 'mtime',
          // 上传时刻兜底禁止固化进 EXIF；本地 mtime / 已恢复 lastModified 可补写
          canPatchExif: uploadTrusted !== false,
        })
      : null

  const isIcloud = !!rel && rel.replace(/\\/g, '/').startsWith('icloud/')
  const isImport = !!rel && rel.replace(/\\/g, '/').startsWith('import/')
  const trustedDir = rel && isTrustedDateRelPath(rel) ? parseTrustedDirParts(rel) : null

  if (uploadTrusted === false) {
    if (mtimeRes) return mtimeRes
    if (trustedDir) {
      const ms = new Date(trustedDir.y, trustedDir.mo - 1, trustedDir.d).getTime()
      return makeResolution(ms, {
        dateSource: 'mtime-upload-fallback',
        dateConfidence: 'low',
        datePrecision: 'day',
        tzSource: 'unknown',
        dateRaw: 'upload-time',
        canPatchExif: false,
      })
    }
    return null
  }

  if (trustedDir) {
    const dirLocalMs = new Date(trustedDir.y, trustedDir.mo - 1, trustedDir.d).getTime()
    const dirDate = `${trustedDir.y}-${pad(trustedDir.mo)}-${pad(trustedDir.d)}`
    if (mtimeRes) {
      const mtimeDate = mtimeRes.takenAtLocal.slice(0, 10)
      if (mtimeDate === dirDate) {
        // 目录与 mtime 同一天：优先 mtime 恢复秒级精度
        const res = makeResolution(new Date(mtimeMs as number).getTime(), {
          dateSource: isIcloud ? 'icloudpd-asset-date' : 'mtime',
          dateConfidence: isIcloud ? 'low' : 'low',
          datePrecision: 'second',
          tzSource: 'library-machine',
          dateRaw: 'mtime',
          canPatchExif: true,
        })
        if (res) return res
      }
    }
    const dirRes = makeResolution(dirLocalMs, {
      dateSource: isIcloud ? 'icloudpd-asset-date' : 'directory-mtime',
      dateConfidence: 'low',
      datePrecision: 'day',
      tzSource: 'library-machine',
      dateRaw: `dir:${dirDate}`,
      canPatchExif: true,
    })
    if (dirRes) return dirRes
  }

  if (mtimeRes) {
    if (isIcloud) {
      return makeResolution(new Date(mtimeMs as number).getTime(), {
        dateSource: 'icloudpd-asset-date',
        dateConfidence: 'low',
        datePrecision: 'second',
        tzSource: 'library-machine',
        dateRaw: 'mtime',
        canPatchExif: true,
      })
    }
    if (isImport) {
      return makeResolution(new Date(mtimeMs as number).getTime(), {
        dateSource: 'mtime',
        dateConfidence: 'low',
        datePrecision: 'second',
        tzSource: 'library-machine',
        dateRaw: 'mtime',
        canPatchExif: true,
      })
    }
    return mtimeRes
  }
  return null
}

export interface ResolveMediaInput {
  kind: 'image' | 'video'
  imageMeta?: ImageMeta | null
  videoMeta?: VideoMeta | null
  /** 实况配对视频的元数据（主图缺元数据时回填） */
  pairedVideoMeta?: VideoMeta | null
  relPath?: string | null
  mtimeMs?: number | null
  uploadMtimeTrusted?: boolean
}

/** 统一入口：元数据优先，元数据缺失或无效时落入兜底链（含实况配对视频回填） */
export function resolveMediaDate(input: ResolveMediaInput): DateResolution | null {
  let primary: DateResolution | null = null
  if (input.kind === 'image') {
    if (input.imageMeta) {
      try {
        primary = resolveFromImageMeta(input.imageMeta, {
          relPath: input.relPath ?? undefined,
          mtimeMs: input.mtimeMs ?? null,
        })
      } catch {
        primary = null
      }
    }
  } else if (input.videoMeta) {
    primary = resolveFromVideoMeta(input.videoMeta)
  }

  const fallback = resolveFallbackDate({
    relPath: input.relPath ?? null,
    mtimeMs: input.mtimeMs ?? null,
    uploadMtimeTrusted: input.uploadMtimeTrusted,
  })

  const isFallbackSource = (s: DateSource | undefined): boolean =>
    s === 'mtime' ||
    s === 'mtime-upload-fallback' ||
    s === 'icloudpd-asset-date' ||
    s === 'directory-mtime'

  // 实况：主图只能落到文件时间兜底时，用配对 MOV 的元数据日期回填
  if (
    input.kind === 'image' &&
    input.pairedVideoMeta &&
    (!primary || isFallbackSource(primary.dateSource)) &&
    input.uploadMtimeTrusted !== false
  ) {
    const v = resolveFromVideoMeta(input.pairedVideoMeta)
    if (v && (v.dateSource === 'video-apple-creation' || v.dateSource === 'video-creation')) {
      const res = makeResolution(new Date(v.takenAtUtc).getTime(), {
        dateSource: 'live-pair-video',
        dateConfidence: v.dateConfidence === 'high' ? 'medium' : v.dateConfidence,
        datePrecision: 'second',
        tzSource: v.tzSource,
        dateRaw: `paired-video:${v.dateRaw ?? ''}`,
        canPatchExif: true,
      })
      if (res) return res
    }
  }

  // 主结果若是带可信 EXIF/视频时间则直接用；若 EXIF 无偏移/置信度低但更可靠也保留
  if (primary) return primary
  return fallback
}

/** 从文件 stat mtime 读毫秒（失败返回 null） */
export function statMtimeMs(absPath: string): number | null {
  try {
    return Math.trunc(fs.statSync(absPath).mtimeMs)
  } catch {
    return null
  }
}

/** 旧数据（date_taken = 本地时间 + 偏移）派生为 DateResolution，迁移 v8 与旧 API 兼容用 */
export function resolutionFromLegacy(dateTaken: string): DateResolution | null {
  const parsed = parseIsoWithOffset(dateTaken)
  if (!parsed) return null
  return makeResolution(parsed.ms, {
    dateSource: 'legacy',
    dateConfidence: 'medium',
    datePrecision: 'second',
    tzSource: 'legacy',
    dateRaw: dateTaken,
    canPatchExif: false,
  })
}

/**
 * 稳定性合并：文件操作（touch mtime / 复制）/元数据被剥离时，不让低置信度兜底覆盖已有高置信度日期。
 * - size 未变仅 mtime 变化（mtime-only）→ 保留旧日期
 * - 旧日期为 high 且新结果是文件时间/目录兜底 → 保留旧日期
 * - 旧日期为 medium 且新结果来自元数据（exif/video）→ 用新结果（允许修复旧解析）
 * - 其余使用新结果
 */
export function mergeDateResolution(
  existing: DateResolution | null | undefined,
  fresh: DateResolution,
  ctx: { sizeChanged: boolean; forceReprobe?: boolean },
): DateResolution {
  if (!existing) return fresh
  if (existing.dateSource === 'legacy') return fresh
  const freshIsFallback =
    fresh.dateSource === 'mtime' ||
    fresh.dateSource === 'mtime-upload-fallback' ||
    fresh.dateSource === 'icloudpd-asset-date' ||
    fresh.dateSource === 'directory-mtime'
  const freshIsMeta =
    fresh.dateSource === 'exif-datetime' ||
    fresh.dateSource === 'exif-create' ||
    fresh.dateSource === 'video-apple-creation' ||
    fresh.dateSource === 'video-creation'
  // size 没变但 mtime 变了 = 典型 touch/复制，不是内容替换：保留原日期，除非显式强制重探
  if (!ctx.sizeChanged && !ctx.forceReprobe) return existing
  if (existing.dateConfidence === 'high' && freshIsFallback) return existing
  if (existing.dateSource === 'exif-icloudpd-patched' && fresh.dateSource === 'exif-icloudpd-patched') {
    return existing
  }
  if (ctx.forceReprobe && !freshIsMeta && existing.dateConfidence !== 'low') return existing
  return fresh
}

/** DateResolution → assets 表新列（顺序与列名固定，供 scanner / 测试共用） */
export function resolutionToColumns(d: DateResolution): {
  taken_at_utc: string
  taken_at_local: string
  tz_offset_minutes: number
  tz_source: TzSource
  date_source: DateSource
  date_confidence: DateConfidence
  date_precision: DatePrecision
  date_raw: string | null
} {
  return {
    taken_at_utc: d.takenAtUtc,
    taken_at_local: d.takenAtLocal,
    tz_offset_minutes: d.tzOffsetMinutes,
    tz_source: d.tzSource,
    date_source: d.dateSource,
    date_confidence: d.dateConfidence,
    date_precision: d.datePrecision,
    date_raw: d.dateRaw,
  }
}