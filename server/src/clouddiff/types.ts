/**
 * 云端对齐检查：领域类型
 *
 * 只放「跨模块共享的数据结构」，不放逻辑。match / store / routes 都依赖它，
 * 因此这里刻意不 import 任何业务模块，避免形成环。
 *
 * 名词口径（与设计文档一致）：
 *   - cloudOnly：云端有、本地 icloud/ 没有 → 只展示
 *   - localOnly：本地有、云端已没有 → 可清理
 *   - review：无法确定为同一项 / 无法确定是否已删除 → 只展示原因
 */

/** 处理建议：仅展示 / 可清理 / 人工确认 */
export type DiffGroup = 'cloudOnly' | 'localOnly' | 'review'

/** 待确认的具体原因（前端据此显示短标签与说明） */
export type ReviewReason = 'dir-drift' | 'duplicate' | 'live-pair-partial'

/** 云端清单里的一项（只有路径信息，没有本地文件） */
export interface CloudOnlyItem {
  /** 归一化后的相对路径（正斜杠、小写），如 `2026/08/14/img_4821.heic` */
  path: string
  filename: string
  /** 相对目录，如 `2026/08/14` */
  dir: string
  kind: 'photo' | 'video'
  /** 从目录名推断的日期（YYYY-MM-DD）；目录不符合约定时为 null */
  dirDate: string | null
}

/** 本地 `icloud/` 下的资产（一条 = 一个资产，实况含配对视频） */
export interface LocalOnlyItem {
  id: number
  /** 原始相对路径（保留反斜杠，前端展示原样） */
  path: string
  filename: string
  type: 'photo' | 'video' | 'live'
  dateTaken: string
  /** 文件大小（主文件）；未知为 null */
  size: number | null
  /** 主文件 mtimeMs；用于 apply 前复核「文件没被换过」 */
  mtime: number | null
  /** 实况配对视频的原始相对路径；非实况为 null */
  liveVideo: string | null
}

/** 待人工确认项：可能是同一项（目录漂移）、同名多份、或实况缺一半 */
export interface ReviewItem {
  /** 关联的本地资产 id；纯云端异常时为 null */
  id: number | null
  path: string
  filename: string
  reason: ReviewReason
  /** 说明文案（直接展示给用户，不做二次翻译） */
  note: string
  /** 云端对应项的归一化路径（有的话） */
  cloudPath: string | null
}

/** 清单可信度：不可信时报告照常出，但禁止执行清理 */
export interface DiffIntegrity {
  ok: boolean
  /** 不通过的具体原因（按严重程度排序，前端逐条展示） */
  reasons: string[]
}

export interface DiffCounts {
  /** 本地 icloud 文件数（实况算 2 个文件） */
  localFiles: number
  /** 云端清单文件数 */
  cloudFiles: number
  /** 完全配对的资产数 */
  matched: number
  cloudOnly: number
  localOnly: number
  review: number
}

export interface DiffReport {
  runId: string
  libraryId: number
  createdAt: string
  integrity: DiffIntegrity
  counts: DiffCounts
  groups: {
    cloudOnly: CloudOnlyItem[]
    localOnly: LocalOnlyItem[]
    review: ReviewItem[]
  }
}

/** 回收区中的一个文件移动记录 */
export interface TrashFile {
  /** 原相对路径（相对库根） */
  from: string
  /** 回收区内的相对路径（相对批目录） */
  to: string
}

/** 回收区里的一个资产（实况含 2 个文件） */
export interface TrashItem {
  assetId: number
  filename: string
  files: TrashFile[]
  size: number | null
}

export interface TrashBatch {
  batchId: string
  libraryId: number
  runId: string
  createdAt: string
  items: TrashItem[]
  /** 部分文件移动失败、已在 manifest 里标记的资产数（需人工处理） */
  partial?: number
}
