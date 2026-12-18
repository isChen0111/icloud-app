/**
 * 资产 DTO：数据库行 → 前端结构（阶段 3-7 从 routes/assets.ts 抽出）
 *
 * 抽出来的理由：`search` 路由与照片墙必须给同一个形状。以前 search 直接从
 * routes/assets.ts 里 import toDto，等于两个路由互相依赖；挪到 domain 层之后
 * 两边都依赖这个模块，路由之间不再有横向依赖。
 */
import type { AssetSource } from '../utils/path.js'
import { getMovedIds } from '../migrate/store.js'

/** 输出给前端的资产结构（不含内部状态字段） */
export interface AssetDto {
  id: number
  type: 'photo' | 'video' | 'live'
  filename: string
  /** 兼容字段：本地壁钟时间 + 偏移（与 takenAtLocal 相同，旧前端继续可用） */
  dateTaken: string
  /** 新日期模型：UTC 绝对时刻（排序语义） */
  takenAtUtc: string
  /** 新日期模型：库/运行机器本地时区壁钟时间 + 偏移（展示/分组） */
  takenAtLocal: string
  /** 日期来源：exif-datetime / mtime / icloudpd-asset-date ... */
  dateSource: string
  /** 日期置信度：high | medium | low */
  dateConfidence: string
  /** 展示口径时区偏移（分钟，东八区 480） */
  tzOffsetMinutes: number | null
  /** 来源子树：icloud | import（前端据此打标/校验筛选口径） */
  source: AssetSource
  /**
   * 「云端还有没有这份东西」——由本地可判据算出，不查云端。
   *
   * - `cloud`    在云端目录（icloud/），云端有什么本机就有什么
   * - `migrated` 在导入目录，且迁移台账记着它是从云端搬下来的（云端原片已删）
   * - `local`    在导入目录，台账里没有（其他设备导入 / 上传，从未上过云端）
   *
   * 为什么不实时问 iCloud：那需要联网 + 一次清单请求，而照片墙每滚一屏都要判一次，
   * 且判据会随云端变化而「昨天还准、今天骗人」。宁可只给能站得住的三态。
   */
  provenance: Provenance
  width: number | null
  height: number | null
  duration: number | null
  orientation: number | null
  gpsLat: number | null
  gpsLon: number | null
  // 注意：这里曾经返回 thumbUrl: `/api/thumb/<id>`。它是死字段（前端一律用
  // api/client.ts 的 thumbUrl() 现拼），而且**不带 size/rev/lib**——任何人顺手用了
  // 它就会绕过缓存键与库作用域，切库后拿到别的库的缩略图。已删除，不要加回来。
  /** 缓存版本号（F-03 修复）：源文件 mtimeMs。文件被覆盖后 mtime 变化 → 前端 URL rev 变化 → 浏览器强制拉取新缩略图 */
  rev: number
}

/** 三态「云端还有没有」，见 AssetDto.provenance */
export type Provenance = 'cloud' | 'migrated' | 'local'

/**
 * 由「来源子树 + 迁移台账」推出三态。
 *
 * 台账那一半只在导入目录下才需要查：`icloud/` 里不可能有迁移产物（迁移是搬出去的）。
 */
export function resolveProvenance(source: AssetSource, id: number, moved: ReadonlySet<number>): Provenance {
  if (source === 'icloud') return 'cloud'
  return moved.has(id) ? 'migrated' : 'local'
}

/** 数据库行类型（assets 表，better-sqlite3 的 .all() 返回 unknown[]，需显式断言） */
export interface AssetRow {
  id: number
  type: string
  filename: string
  source: string | null
  width: number | null
  height: number | null
  duration: number | null
  orientation: number | null
  gps_lat: number | null
  gps_lon: number | null
  file_mtime: number | null
  taken_at_utc: string
  taken_at_local: string
  tz_offset_minutes: number | null
  date_source: string
  date_confidence: string
  date_precision: string
  date_raw: string | null
}

/** 详情查询行：列表字段 + 实况视频路径（详情接口 SELECT *，全字段） */
export interface AssetDetailRow extends AssetRow {
  live_video: string | null
}

const EMPTY_MOVED_IDS: ReadonlySet<number> = new Set()

/**
 * 单行资产的迁移台账集合：只有 import 行才需要读台账，icloud 行直接返回空集合。
 * 照片墙/搜索等批量场景请改用 `toDtoList()`，整页共享一次读取。
 */
export function movedIdsForRow(row: AssetRow): ReadonlySet<number> {
  return row.source === 'import' ? getMovedIds() : EMPTY_MOVED_IDS
}

/** 批量转 DTO：整页最多取一次台账（且页内全是 icloud 行时完全不读） */
export function toDtoList(rows: readonly AssetRow[]): AssetDto[] {
  const movedIds = rows.some((r) => r.source === 'import') ? getMovedIds() : EMPTY_MOVED_IDS
  return rows.map((row) => toDto(row, movedIds))
}

/**
 * 输出给前端的资产结构（不含内部状态字段）；导出供 search 路由复用。
 * `movedIds` 由调用方按请求取一次后传入，避免每行一次台账指纹读盘。
 */
export function toDto(row: AssetRow, movedIds: ReadonlySet<number>): AssetDto {
  const source: AssetSource = row.source === 'import' ? 'import' : 'icloud'
  return {
    id: row.id,
    type: row.type as AssetDto['type'],
    filename: row.filename,
    dateTaken: row.taken_at_local,
    takenAtUtc: row.taken_at_utc,
    takenAtLocal: row.taken_at_local,
    dateSource: row.date_source,
    dateConfidence: row.date_confidence,
    tzOffsetMinutes: row.tz_offset_minutes,
    source,
    provenance: resolveProvenance(source, row.id, movedIds),
    width: row.width,
    height: row.height,
    duration: row.duration,
    orientation: row.orientation,
    gpsLat: row.gps_lat,
    gpsLon: row.gps_lon,
    rev: row.file_mtime ?? 0,
  }
}
