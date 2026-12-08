/**
 * 视频迁移（iCloud 瘦身）：类型定义
 *
 * 语义：把 `icloud/` 下的大容量视频**先删除云端原片、再搬到 `import/`**，
 * 搬迁用「原地 UPDATE assets 行」保留 assetId（缩略图、FTS、忽略状态全部沿用）。
 *
 * 与云端对齐检查的边界：
 *   - 对齐检查对齐的是「本地 icloud/ vs 云端」，只读云端、只动能回收区的本地文件；
 *   - 本模块是唯一会**主动写云端**（删除）的功能，参数白名单单独一份，互不引用。
 */

/** 任务状态（与 clouddiff / import 保持同一套字面量，前端轮询逻辑可复用） */
export type MigrateStatus = 'idle' | 'running' | 'done' | 'error' | 'cancelled'

/** 任务阶段：预检（dry-run）→ 删云端 → 搬本地 → 收尾扫描 */
export type MigratePhase = 'idle' | 'prechecking' | 'deleting' | 'moving' | 'scanning'

/** 候选：只来自 `source='icloud' AND type='video'` */
export interface MigrateCandidate {
  id: number
  filename: string
  /** 相对库根、正斜杠 */
  filePath: string
  size: number
  /** 为 null 的候选不进列表（无法生成云端三键中的 DATE） */
  dateTaken: string
  duration: number | null
  width: number | null
  height: number | null
  /** 预估落点（相对库根、正斜杠）：import/YYYY/MM/DD/<filename> */
  targetPath: string
  /** 已迁移过的资产 id（台账里 status=moved），前端可标「曾迁移」 */
  migratedBefore?: boolean
  /**
   * 待补搬：台账里「云端已删、本地没搬成」的条目。
   * 这类候选**不再走云端核对**（云端那份早就删了，再查只会得到 cloud-missing），
   * 只需要把本地那份搬进 import/。前端据此显示「待补搬」标签并给单独入口。
   */
  fixup?: boolean
}

/** 已迁移进度（分母是当前 icloud 视频总量，分子来自台账） */
export interface MigrateProgress {
  movedCount: number
  movedBytes: number
  /** iCloud 视频总量（当前库实时算） */
  totalCount: number
  totalBytes: number
}

export interface CandidatePage {
  total: number
  totalBytes: number
  /** 本次返回这批的容量合计（前端「已选 N 项 · X GB」与全选提示用） */
  pageBytes: number
  /** 因为「没有拍摄时间」被排除的条数（无法生成云端三键，直接不进候选） */
  skippedNoDate: number
  items: MigrateCandidate[]
  progress: MigrateProgress
}

/**
 * 预检结论（7 种，见产品设计稿 §7）。
 * 只有 `ok` 可迁移；其余一律不动本地文件、不删云端。
 */
export type VerdictKind =
  | 'ok'
  | 'cloud-missing'
  | 'cloud-size-mismatch'
  | 'cloud-ambiguous'
  | 'target-exists-same'
  | 'target-exists-diff'
  | 'local-changed'

export interface PrecheckItem {
  id: number
  filename: string
  kind: VerdictKind
  /** 补充说明（同名大小、云端候选数等），前端折叠区展示 */
  detail?: string
}

/** 云端删除命令的汇总行解析结果 */
export interface CloudDeleteSummary {
  /** dry-run 下是 would_delete，真删时是 deleted */
  deleted: number
  notFound: number
  failed: number
  ambiguous: number
  raw: string
}

export interface PrecheckReport {
  runId: string
  libraryId: number
  createdAt: string
  items: PrecheckItem[]
  okCount: number
  okBytes: number
  /** 本次真正跑了云端核对的条数（其余命中缓存） */
  checkedCount: number
  /** 命中已有结论、没再问云端的条数 */
  cachedCount: number
  /** 云端命令的退出码（1 = 有条目未命中，不代表命令失败） */
  exitCode: number | null
  summary: CloudDeleteSummary | null
  /** 失败时给用户看的 stderr 尾部 */
  stderr: string[]
}

/** 台账里单条迁移记录 */
export interface MigrateLedgerEntry {
  id: number
  filename: string
  size: number
  dateTaken: string
  /** 相对库根的源路径（正斜杠） */
  fromPath: string
  /** 相对库根的落点（正斜杠） */
  toPath: string
  /** 云端是否已删（删了但没搬完的条目会留在这个状态，下次只补搬迁） */
  cloudDeleted: boolean
  status: 'pending-move' | 'moved' | 'failed'
  error?: string
  at: string
}

/** 一个批次 = 一次 apply（≤100 条） */
export interface MigrateBatch {
  batchId: string
  libraryId: number
  startedAt: string
  finishedAt: string | null
  /** 保留字段（V1 的「我已处理」已移除，恒为 null）：批次结构不改，避免旧台账读不出来 */
  ackAt: string | null
  entries: MigrateLedgerEntry[]
}

export interface ApplyOutcome {
  ok: boolean
  status?: number
  error?: string
  batchId?: string
  moved: number
  failed: { id: number; filename: string; reason: string }[]
  skipped: number
  /** 删了云端但本地没搬成的条数（危险状态，必须显示） */
  cloudOnly: number
}
