/**
 * 元数据提取
 *
 * 从媒体文件中读取「拍摄时间 / 尺寸 / 方向 / GPS / 时长」。
 * - 图片：统一走共享 ExifTool 常驻进程（见 metadata/exiftool.ts）读取 EXIF/HEIF 标签。
 *   ExifTool 支持 HEIC/JPEG/PNG，并覆盖 Apple MakerNote 的实况 ContentIdentifier；
 *   不再使用已停更、无法解析 52 字节 ftyp HEIC 且会在 Node 26 泄漏 FileHandle 的 exifr。
 * - 视频：ffprobe（vendor 里的 BtbN lgpl-shared 版）读取时长与分辨率，并从元数据中找
 *   creation_time；找不到就用目录日期/文件时间兜底。
 */
import path from 'node:path'
import { ffprobeJson } from '../ffmpeg.js'
import { toLocalIso } from '../utils/date.js'
import type { ExifRawDates } from './dateResolver.js'
import { getExifTool } from './exiftool.js'
import { hdrFromFfprobeName, type CreationTimeKind } from './mp4/index.js'

/** 从目录 YYYY/MM/DD 解析日期（iCloudPD 默认结构），失败返回 null */
export function parseDateFromDir(filePath: string): string | null {
  // 例：2025/02/17/IMG_1234.HEIC → ['2025','02','17']
  const normalizedPath = filePath.replace(/\\/g, '/')
  const m = normalizedPath.match(/(\d{4})\/(\d{2})\/(\d{2})\//)
  if (!m) return null
  const y = Number(m[1])
  const mo = Number(m[2])
  const d = Number(m[3])
  if (y < 1970 || y > 2100 || mo < 1 || mo > 12 || d < 1 || d > 31) return null
  // 目录只能精确到天 → 取「本地当天零点」。用本地 Date 构造而不是硬编码 +08:00，
  // 这样换时区也不会写错偏移（审查 R-08：与 EXIF 路径统一为同一个表示）
  return toLocalIso(new Date(y, mo - 1, d))
}

/**
 * 库内「目录日期可信」的子树白名单。
 *
 * 只有这两处的 YYYY/MM/DD 是程序自己按真实拍摄日期建出来的：
 *   - `icloud/`：icloudpd 按 iCloud 返回的 assetDate 建目录，结构固定；
 *   - `import/`：导入时按 resolveDate() 的结果建目录。
 *
 * 库根下的其他位置都可能是用户手动复制进来的，目录名与拍摄日期没有必然关系。
 * 实测反例（2026-11-01）：把一个备份目录整体复制成 `lib/我的备份/2021/07/08/`，
 * 里面那张 2016 年拍的照片会被目录日期强行改成 2021-07-08 零点——既错日期，
 * 又丢秒级精度。因此白名单外的路径一律不采信目录，只走 EXIF → mtime。
 */
const TRUSTED_DATE_SUBTREES = ['icloud/', 'import/']

/** 该库内相对路径是否位于「目录日期可信」的子树内（见 TRUSTED_DATE_SUBTREES） */
export function isTrustedDateDir(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/')
  return TRUSTED_DATE_SUBTREES.some((prefix) => normalized.startsWith(prefix))
}

/** 图片元数据（EXIF 提取结果） */
export interface ImageMeta {
  /** 拍摄时间（ISO8601 字符串）或 null；= dateTimeOriginal ?? createDate */
  dateTaken: string | null
  /**
   * EXIF 0x9003 DateTimeOriginal（已归一化）。null 表示文件**没有该标签**——
   * 补写 EXIF 的判据就是它是否为 null（见 metadata/exifWrite.ts），
   * 所以这里不能和 CreateDate 合并成 dateTaken，否则分不清「本来就有」和「兜底来的」。
   */
  dateTimeOriginal: string | null
  /** EXIF 0x9004 CreateDate / DateTimeDigitized（已归一化），null 表示没有该标签 */
  createDate: string | null
  /** 原始 EXIF 日期字段（未复活/未翻译），供统一 Resolver 解析偏移、亚秒与 icloudpd 补写特征 */
  dateRaw?: ExifRawDates
  /**
   * 是否带有相机/原始拍摄元数据（厂商、型号、软件、XMP、镜头曝光、GPS、实况 UUID 等）。
   * 旧版 icloudpd --set-exif-datetime 只会往极简 EXIF 里补三个日期；带这些字段的是原生/已编辑照片，
   * 不应被 isIcloudpdPatchedExif 误判为历史补写。
   */
  hasOriginalMetadata: boolean
  /** EXIF 方向 1~8 */
  orientation: number | null
  /** 像素尺寸（可能为 null，此时需 sharp 兜底） */
  width: number | null
  height: number | null
  gps: { lat: number; lon: number } | null
  /**
   * 实况内容标识（Apple MakerNote 0x0011，36 字符 UUID）。
   * 与配对视频的 `com.apple.quicktime.content.identifier` 相同即同一张实况。
   * null = 文件里没有这个标签（非 Apple 来源 / 非实况 / 被外部工具剥掉了 MakerNote）。
   */
  contentIdentifier: string | null
}

/** ExifTool 返回标签的最小结构（只声明本模块实际用到的字段） */
export interface ExifToolImageTags {
  DateTimeOriginal?: unknown
  CreateDate?: unknown
  ModifyDate?: unknown
  OffsetTimeOriginal?: unknown
  OffsetTimeDigitized?: unknown
  SubSecTimeOriginal?: unknown
  SubSecTimeDigitized?: unknown
  Orientation?: unknown
  ImageWidth?: unknown
  ImageHeight?: unknown
  GPSLatitude?: unknown
  GPSLongitude?: unknown
  GPSLatitudeRef?: unknown
  GPSLongitudeRef?: unknown
  ContentIdentifier?: unknown
  Make?: unknown
  Model?: unknown
  Software?: unknown
  CreatorTool?: unknown
  XMPToolkit?: unknown
  LensModel?: unknown
  ISO?: unknown
  FNumber?: unknown
  FocalLength?: unknown
  ExposureTime?: unknown
  ExposureCompensation?: unknown
}

const UUID_TEXT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const EXIF_DATE_RAW_RE =
  /^(\d{4})[:\-/](\d{2})[:\-/](\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:\s*(Z|[+-]\d{2}:?\d{2}))?$/

const pad2 = (n: number): string => String(n).padStart(2, '0')

/** 标签值 → 去空白字符串；数字标签（如 SubSecTimeOriginal）统一转字符串 */
function tagText(v: unknown): string | null {
  if (typeof v === 'string') {
    const s = v.trim()
    return s ? s : null
  }
  if (typeof v === 'number' && Number.isFinite(v)) return String(v)
  return null
}

interface SplitExifDate {
  /** EXIF 原生格式 `YYYY:MM:DD HH:MM:SS`，不带亚秒和时区 */
  date: string | null
  offset: string | null
  subSec: string | null
}

/**
 * 拆解 ExifTool 的日期标签。
 *
 * exiftool-vendored 会把 DateTimeOriginal 反序列化成 ExifDateTime，其 rawValue 可能是
 * `2026:12:20 18:29:49.116+08:00` 这种「亚秒 + 时区」合并形态；但 dateResolver 需要的是
 * 原始无时区壁钟时间 + 独立的 OffsetTime/SubSecTime 字段。这里统一拆成两者，
 * 避免把带偏移的字符串交给 parseExifDateTime 后误判时区。
 */
function splitExifDate(value: unknown): SplitExifDate {
  const empty: SplitExifDate = { date: null, offset: null, subSec: null }
  if (value == null) return empty

  if (typeof value === 'object') {
    const o = value as Record<string, unknown>
    const parts = [o.year, o.month, o.day, o.hour, o.minute, o.second]
    let date: string | null = null
    if (parts.every((n): n is number => typeof n === 'number' && Number.isFinite(n))) {
      date =
        `${String(parts[0]).padStart(4, '0')}:${pad2(parts[1])}:${pad2(parts[2])} ` +
        `${pad2(parts[3])}:${pad2(parts[4])}:${pad2(parts[5])}`
    }
    const raw = typeof o.rawValue === 'string' ? o.rawValue.trim() : ''
    const m = raw ? raw.match(EXIF_DATE_RAW_RE) : null
    if (m) {
      return {
        date: date ?? `${m[1]}:${m[2]}:${m[3]} ${m[4]}:${m[5]}:${m[6]}`,
        subSec: m[7] ?? null,
        offset: m[8] ?? null,
      }
    }
    return date ? { date, offset: null, subSec: null } : empty
  }

  const m = String(value).trim().match(EXIF_DATE_RAW_RE)
  if (!m) return empty
  return {
    date: `${m[1]}:${m[2]}:${m[3]} ${m[4]}:${m[5]}:${m[6]}`,
    subSec: m[7] ?? null,
    offset: m[8] ?? null,
  }
}

/** 数字 / 数值字符串 / rational 字符串 / 带单位字符串（"6.0 mm"）→ 有限数字 */
function numberFromTag(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (typeof v !== 'string') return null
  const s = v.trim()
  if (!s) return null
  const fraction = s.match(/^([+-]?\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)$/)
  if (fraction) {
    const n = Number(fraction[1])
    const d = Number(fraction[2])
    return Number.isFinite(n) && Number.isFinite(d) && d !== 0 ? n / d : null
  }
  const m = s.match(/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)/)
  if (!m) return null
  const n = Number(m[0])
  return Number.isFinite(n) ? n : null
}

function integerFromTag(v: unknown): number | null {
  const n = numberFromTag(v)
  return n != null && Number.isInteger(n) ? n : null
}

/** GPS 坐标（ExifTool 默认返回十进制度；兼容字符串和 DMS 文本）+ 经纬度方向修正 */
function coordinateFromTag(v: unknown, ref: unknown, negativeRef: string): number | null {
  let n: number | null = null
  if (typeof v === 'number') {
    n = Number.isFinite(v) ? v : null
  } else if (typeof v === 'string') {
    const s = v.trim()
    if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(s)) {
      n = Number(s)
    } else {
      const m = s.match(/^([+-]?\d+(?:\.\d+)?)\D+(\d+(?:\.\d+)?)\s*['′]\D*(\d+(?:\.\d+)?)/)
      if (m) {
        const deg = Number(m[1])
        const sign = deg < 0 ? -1 : 1
        const abs = Math.abs(deg)
        n = sign * (abs + Number(m[2]) / 60 + Number(m[3]) / 3600)
      }
    }
  }
  if (n == null || !Number.isFinite(n)) return null
  const r = tagText(ref)?.toUpperCase()
  if (r?.startsWith(negativeRef) && n > 0) return -n
  return n
}

function gpsFromTags(tags: ExifToolImageTags): { lat: number; lon: number } | null {
  const lat = coordinateFromTag(tags.GPSLatitude, tags.GPSLatitudeRef, 'S')
  const lon = coordinateFromTag(tags.GPSLongitude, tags.GPSLongitudeRef, 'W')
  return lat != null && lon != null ? { lat, lon } : null
}

function uuidOrNull(v: unknown): string | null {
  const s = tagText(v)
  return s && UUID_TEXT_RE.test(s) ? s : null
}

/** 空图片元数据（解析失败/非图片时的降级返回） */
function emptyImageMeta(): ImageMeta {
  return {
    dateTaken: null,
    dateTimeOriginal: null,
    createDate: null,
    dateRaw: {
      dateTimeOriginal: null,
      createDate: null,
      modifyDate: null,
      offsetTimeOriginal: null,
      offsetTimeDigitized: null,
      subSecTimeOriginal: null,
      subSecTimeDigitized: null,
    },
    hasOriginalMetadata: false,
    orientation: null,
    width: null,
    height: null,
    gps: null,
    contentIdentifier: null,
  }
}

/** 纯函数：把 ExifTool 图片标签映射为扫描入库使用的 ImageMeta（便于单测） */
export function imageMetaFromExifToolTags(tags: ExifToolImageTags): ImageMeta {
  const dto = splitExifDate(tags.DateTimeOriginal)
  const cdt = splitExifDate(tags.CreateDate)
  const mdt = splitExifDate(tags.ModifyDate)
  const dateRaw: ExifRawDates = {
    dateTimeOriginal: dto.date,
    createDate: cdt.date,
    modifyDate: mdt.date,
    offsetTimeOriginal: tagText(tags.OffsetTimeOriginal) ?? dto.offset,
    offsetTimeDigitized: tagText(tags.OffsetTimeDigitized) ?? cdt.offset,
    subSecTimeOriginal: dto.subSec ?? tagText(tags.SubSecTimeOriginal),
    subSecTimeDigitized: cdt.subSec ?? tagText(tags.SubSecTimeDigitized),
  }
  const dateTimeOriginal = normalizeDate(dateRaw.dateTimeOriginal)
  const createDate = normalizeDate(dateRaw.createDate)
  const gps = gpsFromTags(tags)
  const contentIdentifier = uuidOrNull(tags.ContentIdentifier)
  const hasOriginalMetadata =
    !!tagText(tags.Make) ||
    !!tagText(tags.Model) ||
    !!tagText(tags.Software) ||
    !!tagText(tags.CreatorTool) ||
    !!tagText(tags.XMPToolkit) ||
    !!tagText(tags.LensModel) ||
    numberFromTag(tags.ISO) != null ||
    numberFromTag(tags.FNumber) != null ||
    numberFromTag(tags.FocalLength) != null ||
    numberFromTag(tags.ExposureTime) != null ||
    numberFromTag(tags.ExposureCompensation) != null ||
    gps != null ||
    contentIdentifier != null
  return {
    dateTaken: dateTimeOriginal ?? createDate,
    dateTimeOriginal,
    createDate,
    dateRaw,
    hasOriginalMetadata,
    orientation: integerFromTag(tags.Orientation),
    width: integerFromTag(tags.ImageWidth),
    height: integerFromTag(tags.ImageHeight),
    gps,
    contentIdentifier,
  }
}

/** 解析图片 EXIF。传入绝对路径。 */
export async function readImageMeta(absPath: string): Promise<ImageMeta> {
  try {
    const tags = (await getExifTool().read(absPath)) as unknown as ExifToolImageTags
    return imageMetaFromExifToolTags(tags)
  } catch {
    // 文件损坏 / exiftool 不可用等失败时返回空对象，由调用方兜底
    return emptyImageMeta()
  }
}

/** 视频元数据（ffprobe 结果） */
export interface VideoMeta {
  duration: number | null
  width: number | null
  height: number | null
  /** 元数据里的创建时间（ISO8601）或 null */
  creationTime: string | null
  /**
   * 扫描探测阶段附带：creationTime 字段状态。
   * 'zero' = mvhd 明确写 0（没有拍摄时间信息），不应每轮重探 ffprobe；
   * 不写入数据库，扫描快路径完整性判断与 L3 对比使用。
   */
  creationTimeKind?: CreationTimeKind
  /** Apple QuickTime com.apple.quicktime.creationdate（通常带拍摄地偏移） */
  appleCreationDate?: string | null
  /** 扫描 L3 对比用：是否 HDR 传输特性；null/undefined 表示无法判断 */
  hdr?: boolean | null
  /**
   * 实况内容标识（`com.apple.quicktime.content.identifier`）。
   * 与静止帧的 MakerNote UUID 相同即同一张实况；独立视频/非 Apple 来源为 null。
   * 走 format.tags 白拿——这个 tag 本来就在 ffprobe 的输出里，不额外加 IO。
   */
  contentIdentifier: string | null
}

/**
 * 全量 EXIF 元数据（信息面板用）。
 * 与扫描用的 readImageMeta 分离：扫描只需少量字段、追求速度；
 * 信息面板低频（点开才解析），一次全量取回不额外增加解析成本。
 */
export interface ImageFullMeta {
  takenAt: string | null
  /** 厂商，如 "Apple" */
  make: string | null
  /** 型号，如 "iPhone X" */
  model: string | null
  /** 镜头描述，如 "iPhone X back dual camera 4mm f/1.8" */
  lens: string | null
  iso: number | null
  /** 光圈值，如 2.4 */
  fNumber: number | null
  /** 焦距（毫米），如 52 */
  focalLength: number | null
  /** 快门（秒），如 1/25 → 0.04 */
  exposureTime: number | null
  /** 曝光补偿（EV），如 -1 */
  exposureBias: number | null
  gps: { lat: number; lon: number } | null
}

function emptyImageFullMeta(): ImageFullMeta {
  return {
    takenAt: null,
    make: null,
    model: null,
    lens: null,
    iso: null,
    fNumber: null,
    focalLength: null,
    exposureTime: null,
    exposureBias: null,
    gps: null,
  }
}

/** 纯函数：把 ExifTool 图片标签映射为信息面板使用的 ImageFullMeta（便于单测） */
export function imageFullMetaFromExifToolTags(tags: ExifToolImageTags): ImageFullMeta {
  const dto = splitExifDate(tags.DateTimeOriginal)
  const cdt = splitExifDate(tags.CreateDate)
  return {
    takenAt: normalizeDate(dto.date ?? cdt.date),
    make: tagText(tags.Make),
    model: tagText(tags.Model),
    lens: tagText(tags.LensModel),
    iso: numberFromTag(tags.ISO),
    fNumber: numberFromTag(tags.FNumber),
    focalLength: numberFromTag(tags.FocalLength),
    exposureTime: numberFromTag(tags.ExposureTime),
    exposureBias: numberFromTag(tags.ExposureCompensation),
    gps: gpsFromTags(tags),
  }
}

/** 解析图片全量 EXIF（信息面板用）。传入绝对路径。 */
export async function readImageFullMeta(absPath: string): Promise<ImageFullMeta> {
  try {
    const tags = (await getExifTool().read(absPath)) as unknown as ExifToolImageTags
    return imageFullMetaFromExifToolTags(tags)
  } catch {
    // 解析失败（损坏文件等）：返回全空，由调用方兜底展示
    return emptyImageFullMeta()
  }
}

/** 全量视频元数据（信息面板用；在 VideoMeta 基础上增加编码/码率） */
export interface VideoFullMeta extends VideoMeta {
  /**
   * 这次探测到底读到东西没有。
   *
   * `false` = ffprobe 起不来 / 超时被 kill / 不是媒体文件 / 输出里没有 format 段；
   * 此时其余字段一律 null，**和「文件本身这几个字段就是空的」不是一回事**。
   *
   * 为什么要这个标志：本函数吞掉所有异常（信息面板不能因为一个坏文件就 500），
   * 于是调用方拿到的永远是一个对象。扫描的 L3 复核曾据此把「ffprobe 读失败」
   * 当成「ffprobe 读到了空值」，再跟纯 JS 的结果一比就判为不一致——
   * 一次超时就能把整轮扫描的剩余视频全部退回那条正在超时的慢路径。
   */
  ok: boolean
  /** 视频编码，如 "h264" / "hevc" */
  codec: string | null
  /** 码率（bps），优先视频流，回退容器 */
  bitRate: number | null
  /** 是否 HDR 传输特性（color_transfer 映射）；未知为 null */
  hdr: boolean | null
  /** 视频流带裁剪 side_data 时的显示尺寸（与纯 JS tkhd 同口径）；无裁剪为 null */
  displayWidth: number | null
  displayHeight: number | null
}

/**
 * ffprobe 有时把同一个 tag 输出成分号拼接的多值
 * （如 creation_time = "2026-02-25T09:26:03.000000Z;2026-02-25T09:26:03Z"）。
 * 取第一个非空值，避免 Date.parse 整串失败造成误判。
 */
export function normalizeFfprobeTagText(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const first = v
    .split(';')
    .map((s) => s.trim())
    .find(Boolean)
  return first ?? null
}

function croppedDisplaySize(stream: {
  width?: number
  height?: number
  side_data_list?: Array<{
    side_data_type?: string
    crop_top?: number
    crop_bottom?: number
    crop_left?: number
    crop_right?: number
  }>
}): { width: number | null; height: number | null } {
  if (typeof stream.width !== 'number' || typeof stream.height !== 'number') {
    return { width: null, height: null }
  }
  const crop = stream.side_data_list?.find((s) => (s.side_data_type ?? '').toLowerCase().includes('crop'))
  if (!crop) return { width: null, height: null }
  const width = stream.width - (crop.crop_left ?? 0) - (crop.crop_right ?? 0)
  const height = stream.height - (crop.crop_top ?? 0) - (crop.crop_bottom ?? 0)
  return width > 0 && height > 0 ? { width, height } : { width: null, height: null }
}

/** 只问 ffprobe 视频流色彩传输特性；失败或未知返回 null（缩略图兜底用） */
export async function readVideoHdr(absPath: string): Promise<boolean | null> {
  try {
    const data = await ffprobeJson(absPath)
    const stream = data.streams?.find((s) => s.codec_type === 'video')
    return hdrFromFfprobeName(stream?.color_transfer)
  } catch {
    return null
  }
}

function numOrNull(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string' && v !== '') {
    const n = Number(v)
    return Number.isFinite(n) ? n : null
  }
  return null
}

/**
 * 解析视频全量元数据（信息面板用）。
 *
 * **不抛错**：ffprobe 起不来、超时、文件损坏一律返回 `ok: false` 的全空对象。
 * 这是信息面板的要求（一个坏文件不该让详情返回 500），代价是调用方必须看 `ok`
 * 才能区分「读失败」与「读到了空值」——`readVideoMeta` 是它的无 `ok` 版本，
 * 只给「有没有都行」的调用方用（入库填字段、导入解析拍摄日期）。
 */
export async function readVideoFullMeta(absPath: string): Promise<VideoFullMeta> {
  try {
    const data = await ffprobeJson(absPath)
    if (!data.format) {
      return {
        ok: false,
        duration: null,
        width: null,
        height: null,
        creationTime: null,
        appleCreationDate: null,
        contentIdentifier: null,
        codec: null,
        bitRate: null,
        hdr: null,
        displayWidth: null,
        displayHeight: null,
      }
    }
    const stream = data.streams?.find((s) => s.codec_type === 'video')
    const creation = normalizeFfprobeTagText(data.format.tags?.creation_time)
    const appleCreation = normalizeFfprobeTagText(
      data.format.tags?.['com.apple.quicktime.creationdate'] ?? data.format.tags?.creationDate,
    )
    // 实况 MOV 的 UUID：ffprobe 把它放在容器级 tags 里（-show_format 已含全部 tags）
    const cid = normalizeFfprobeTagText(data.format.tags?.['com.apple.quicktime.content.identifier'])
    const cropped = croppedDisplaySize(stream ?? {})
    return {
      ok: true,
      duration: numOrNull(data.format.duration),
      width: stream?.width ?? null,
      height: stream?.height ?? null,
      creationTime: creation,
      appleCreationDate: appleCreation,
      contentIdentifier: cid,
      codec: stream?.codec_name ?? null,
      bitRate: numOrNull(stream?.bit_rate) ?? numOrNull(data.format.bit_rate),
      hdr: hdrFromFfprobeName(stream?.color_transfer),
      displayWidth: cropped.width,
      displayHeight: cropped.height,
    }
  } catch {
    return {
      ok: false,
      duration: null,
      width: null,
      height: null,
      creationTime: null,
      appleCreationDate: null,
      contentIdentifier: null,
      codec: null,
      bitRate: null,
      hdr: null,
      displayWidth: null,
      displayHeight: null,
    }
  }
}

/** 解析视频元数据。 */
export async function readVideoMeta(absPath: string): Promise<VideoMeta> {
  const full = await readVideoFullMeta(absPath)
  return {
    duration: full.duration,
    width: full.width,
    height: full.height,
    creationTime: full.creationTime,
    appleCreationDate: full.appleCreationDate,
    contentIdentifier: full.contentIdentifier,
  }
}

/**
 * 归一化 EXIF 时间字符串 → 「本地时间 + 偏移」ISO8601（兼容 Date 对象和字符串）。
 *
 * R-08（2026-10-28）：原来 Date 分支返回 `toISOString()`（UTC，带 Z），
 * 与目录兜底的 `+08:00` 表示混在同一列，导致排序错位、按月分组切到 UTC 月份。
 * 现在所有分支都收敛到 `toLocalIso()` 的同一个表示。
 */
export function normalizeDate(v: unknown): string | null {
  if (!v) return null
  if (v instanceof Date) return toLocalIso(v)
  const s = String(v).trim()
  if (!s) return null
  // 已含日期时间（如 "2025-02-17T18:55:12.000+08:00"、ffprobe 的
  // "2024-09-13T00:40:28.000000Z"）→ 解析后统一成本地偏移表示，不再原样返回。
  // 注意 ffprobe 会给 6 位小数：先截到 3 位再交给 Date，避免个别运行时解析成 Invalid Date。
  if (/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(s)) {
    const d = new Date(s.replace(/(\.\d{3})\d+/, '$1'))
    return Number.isNaN(d.getTime()) ? null : toLocalIso(d)
  }
  // "2025:02:17 18:55:12"（EXIF 常见格式，无时区）→ 按本地时间解释后统一表示
  const m = s.match(/(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/)
  if (m) {
    const local = new Date(
      Number(m[1]),
      Number(m[2]) - 1,
      Number(m[3]),
      Number(m[4]),
      Number(m[5]),
      Number(m[6]),
    )
    return toLocalIso(local)
  }
  return null
}

/** 文件名（不含扩展名），用于实况配对 */
export function baseName(fileName: string): string {
  return path.basename(fileName, path.extname(fileName))
}
