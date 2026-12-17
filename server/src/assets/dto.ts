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
  /** 日期来源：exif-datetime / mtime / icloudpd-asset-date / legacy ... */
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
export function resolveProvenance(source: AssetSource, id: number, moved: Set<number>): Provenance {
  if (source === 'icloud') return 'cloud'
  return moved.has(id) ? 'migrated' : 'local'
}

/** 数据库行类型（assets 表，better-sqlite3 的 .all() 返回 unknown[]，需显式断言） */
export interface AssetRow {
  id: number
  type: string
  filename: string
  date_taken: string
  source: string | null
  width: number | null
  height: number | null
  duration: number | null
  orientation: number | null
  gps_lat: number | null
  gps_lon: number | null
  file_mtime: number | null
  taken_at_utc?: string | null
  taken_at_local?: string | null
  tz_offset_minutes?: number | null
  date_source?: string | null
  date_confidence?: string | null
  date_precision?: string | null
  date_raw?: string | null
}

/** 详情查询行：列表字段 + 实况视频路径（详情接口 SELECT *，全字段） */
export interface AssetDetailRow extends AssetRow {
  live_video: string | null
}

/** 输出给前端的资产结构（不含内部状态字段）；导出供 search 路由复用 */
export function toDto(row: AssetRow): AssetDto {
  // 历史行在启动回填完成前可能还是 NULL；按路径兜底，语义与回填口径一致
  const source: AssetSource = row.source === 'import' ? 'import' : 'icloud'
  const takenAtLocal = row.taken_at_local ?? row.date_taken
  const takenAtUtc =
    row.taken_at_utc ??
    (() => {
      const d = new Date(row.date_taken)
      return Number.isNaN(d.getTime()) ? row.date_taken : d.toISOString()
    })()
  return {
    id: row.id,
    type: row.type as AssetDto['type'],
    filename: row.filename,
    dateTaken: takenAtLocal,
    takenAtUtc,
    takenAtLocal,
    dateSource: row.date_source ?? 'legacy',
    dateConfidence: row.date_confidence ?? 'medium',
    tzOffsetMinutes: row.tz_offset_minutes ?? null,
    source,
    // 台账读取走缓存（getMovedIds），每行只是一次 Set.has，不读盘
    provenance: resolveProvenance(source, row.id, getMovedIds()),
    width: row.width,
    height: row.height,
    duration: row.duration,
    orientation: row.orientation,
    gpsLat: row.gps_lat,
    gpsLon: row.gps_lon,
    rev: row.file_mtime ?? 0,
  }
}
