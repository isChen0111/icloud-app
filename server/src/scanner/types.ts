/**
 * 扫描流水线的共享数据结构（阶段 3-8 拆段时抽出）
 *
 * 只放「形状」与纯数据转换，不放流程。拆成六段后，collect → probe → ingest 三段要靠
 * 同一份 `RawFile` / `ProbeCache` 交接；类型若跟着其中某一段走，另外两段就会反向依赖它，
 * 拆完仍然是一条环。
 */
import type { ImageMeta, VideoMeta } from '../metadata/index.js'

/** 单个待入库文件（收集段产出，后面所有段都只读它） */
export interface RawFile {
  /** 相对库根的路径，如 2025/02/17/IMG_1234.HEIC */
  relPath: string
  /** 绝对路径 */
  absPath: string
  /** 文件名（含扩展名） */
  fileName: string
  kind: 'image' | 'video'
  /** 源文件签名（F-03 修复）：size 字节数；mtimeMs 修改时间（毫秒，取整防抖动） */
  size: number
  mtimeMs: number
}

/**
 * 已入库资产的现有元数据快照（增量续跑复用）。
 *
 * 之前用 Set 直接 continue 跳过，会导致重扫时 type/live_video 配对修正永远不生效；
 * 改成带值的 Map 后，已入库资产也会走一遍「是否需要写库」的判断。
 */
export interface ExistingMeta {
  dateTaken: string | null
  width: number | null
  height: number | null
  duration: number | null
  orientation: number | null
  gpsLat: number | null
  gpsLon: number | null
  /**
   * 配对结果（2026-11-03 稳态跳过写库）：这两列是 13 列里唯一有「修正语义」的
   * —— 其余元数据在复用分支里原样写回，是幂等空操作。必须读出来参与比较，
   * 否则跳过写库会让配对修正永久失效（重扫不再纠正 type/live_video）。
   */
  type: string
  liveVideo: string | null
  /** 实况内容标识（UUID）。签名未变的文件配对时直接取这里，零 IO */
  contentIdentifier: string | null
  /** 配对视频的 UUID（与 live_video 一起参与「配对结果是否变化」判断） */
  liveVideoCid: string | null
  /** F-03 修复：上次扫描记录的源文件签名（新库为 null） */
  size: number | null
  mtimeMs: number | null
  /** 视频元数据来源（#5）：'ffprobe' | 'container'，非视频为 null */
  metaSource: string | null
  /** 来源子树（2026-12-05）：icloud | import */
  source: string | null
  /** 日期解析 v8 新列（旧库经迁移回填；缺失时为 null） */
  takenAtUtc: string | null
  takenAtLocal: string | null
  tzOffsetMinutes: number | null
  tzSource: string | null
  dateSource: string | null
  dateConfidence: string | null
  datePrecision: string | null
  dateRaw: string | null
}

/**
 * ②′ 探测段的产出，交给配对与入库两段共用。
 *
 * 为什么不各自再读一遍文件：图片元数据（exifr）与视频元数据（ffprobe）都是「打开文件 +
 * 解容器」，一张实况要两半都读。探测段已经读过的，入库段直接用缓存，避免同一文件跑两遍。
 */
export interface ProbeCache {
  /** relPath → 实况内容标识（UUID），未探测到的记 null */
  cidOf: Map<string, string | null>
  /** 图片元数据缓存（仅探测过的文件有值；入库段优先用它） */
  imageMeta: Map<string, ImageMeta>
  /** 视频元数据缓存（同上；探测段读标识，入库段直接复用，同一个视频只读一遍） */
  videoMeta: Map<string, VideoMeta>
  /** 视频元数据来源（#5 L4）：'ffprobe' 或 'container'，写进 assets.meta_source 列 */
  metaSource: Map<string, 'ffprobe' | 'container'>
}

/** 该文件的实况内容标识（缺失一律视为 null，调用方不必再判 undefined） */
export function cidOfFile(cache: ProbeCache, f: RawFile): string | null {
  return cache.cidOf.get(f.relPath) ?? null
}
