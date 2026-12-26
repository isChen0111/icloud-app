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

/**
 * 待确认的具体原因（前端据此显示短标签与说明）。
 *
 * `dir-drift` 已不再产生（跨目录按名字兜底在 2026-12-08 删除，见 match.ts 头注释），
 * 保留字面量只是为了旧报告仍能正常显示——报告在 cache 里能留 10 份。
 */
export type ReviewReason = 'dir-drift' | 'duplicate' | 'live-pair-partial'

/** 云端清单里的一项（只有路径信息，没有本地文件） */
export interface CloudOnlyItem {
  /** 归一化后的相对路径（正斜杠、小写），如 `2026/08/14/img_4821.heic`
   *  —— 这是**匹配键**，不要直接拿去显示（见 displayPath） */
  path: string
  /** 展示用路径（正斜杠、保留云端真实大小写），如 `2026/08/14/IMG_4821.HEIC` */
  displayPath: string
  /** 展示用文件名（保留真实大小写） */
  filename: string
  /** 相对目录，如 `2026/08/14` */
  dir: string
  kind: 'photo' | 'video'
  /** 从目录名推断的日期（YYYY-MM-DD）；目录不符合约定时为 null */
  dirDate: string | null
}

/** 本地多余副本的原因分类 */
export type LocalDuplicateCause = 'icloudpd-exif-duplicate' | 'local-extra'

/** 同键精确认领后剩下的本地多余副本备注（只出现在这类 localOnly 项上） */
export interface LocalDuplicateInfo {
  /** 已被认领的本地原文件名（与云端精确同名） */
  matchedFilename: string
  cause: LocalDuplicateCause
  /** 列表行简短备注 */
  summary: string
  /** 右侧详情完整说明 */
  note: string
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
  /** 仅「云端同键 1 份、本地精确同名认领后剩下的多余副本」才有 */
  duplicate?: LocalDuplicateInfo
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
