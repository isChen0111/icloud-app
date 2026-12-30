/**
 * 导入专用的「拍摄日期」确定链
 *
 * 已统一接入 metadata/dateResolver：
 *   图片：EXIF DateTimeOriginal（含 OffsetTimeOriginal/SubSec）→ CreateDate → 兜底
 *   视频：纯 JS mp4 模块（含 Apple Keys creationdate）→ ffprobe → 兜底
 *   兜底：本地/上传恢复的 mtime；上传缺少 lastModified 时标记 mtime-upload-fallback 且禁止补写 EXIF
 *   实况：主图缺元数据时可用配对 MOV 的元数据日期回填
 *
 * 导入来源目录结构多样，不使用导入源目录名推断日期（只有库内 icloud//import/ 子树才采信目录）。
 */
import { readImageMeta, readVideoMeta, type ImageMeta, type VideoMeta } from '../metadata/index.js'
import { probeMp4, validateMp4Probe } from '../metadata/mp4/index.js'
import {
  statMtimeMs,
  resolveMediaDate,
  type DateResolution,
  type DateSource as ResolverDateSource,
} from '../metadata/dateResolver.js'

export type MediaKind = 'image' | 'video'

/** 兼容旧调用方的来源字段（保留 exif-datetime / exif-create / video-creation / mtime） */
export type DateSource = ResolverDateSource

export interface ResolvedDate {
  /** 本地壁钟时间 + 偏移的 ISO8601（如 '2015-05-03T11:46:57+08:00'），用于归档目录 */
  iso: string
  source: DateSource
  confidence: DateResolution['dateConfidence']
  precision: DateResolution['datePrecision']
  canPatchExif: boolean
  resolution: DateResolution
}

export interface ResolveDateOptions {
  uploadMtimeTrusted?: boolean
  pairedVideoMeta?: VideoMeta | null
  /** 调用方已有元数据时可直接传入，避免重复读文件 */
  imageMeta?: ImageMeta | null
  videoMeta?: VideoMeta | null
}

/** 视频元数据：优先纯 JS 容器解析（含 Apple Keys 创建日期），失败再回退 ffprobe */
export async function readVideoMetaForImport(absPath: string): Promise<VideoMeta> {
  const probe = await probeMp4(absPath)
  if (probe) {
    const vm = validateMp4Probe(probe)
    if (vm) return vm
  }
  return readVideoMeta(absPath)
}

/**
 * 解析单个媒体文件的拍摄日期及来源，文件不可读时返回 null（无元数据且 stat 失败）。
 */
export async function resolveDate(
  absPath: string,
  kind: MediaKind,
  opts: ResolveDateOptions = {},
): Promise<ResolvedDate | null> {
  const mtimeMs = statMtimeMs(absPath)
  let imageMeta = opts.imageMeta ?? null
  let videoMeta = opts.videoMeta ?? null

  if (kind === 'image') {
    if (!imageMeta) imageMeta = await readImageMeta(absPath)
  } else if (!videoMeta) {
    videoMeta = await readVideoMetaForImport(absPath)
  }

  const resolution = resolveMediaDate({
    kind,
    imageMeta,
    videoMeta,
    pairedVideoMeta: opts.pairedVideoMeta ?? null,
    relPath: null,
    mtimeMs,
    uploadMtimeTrusted: opts.uploadMtimeTrusted,
  })
  if (!resolution) return null

  return {
    iso: resolution.takenAtLocal,
    source: resolution.dateSource,
    confidence: resolution.dateConfidence,
    precision: resolution.datePrecision,
    canPatchExif: resolution.canPatchExif,
    resolution,
  }
}
