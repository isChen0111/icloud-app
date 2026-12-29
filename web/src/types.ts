/**
 * 领域类型定义（与后端 API 返回结构一一对应）
 */

/** 资产类型：photo 普通照片 / video 普通视频 / live 实况照片 */
export type AssetType = 'photo' | 'video' | 'live'

/** 资产来源次子树：icloud = iCloudPD 下载 / import = 用户导入 */
export type AssetSource = 'icloud' | 'import'

/** 照片墙来源筛选：all = 不筛选 */
export type SourceFilter = 'all' | AssetSource

/** 照片墙类型筛选：all = 不筛选（类别本身见上面的 AssetType） */
export type TypeFilter = 'all' | AssetType

/**
 * 「云端还有没有这份东西」——后端由本地可判据算出，不查云端（见 AssetDto.provenance）
 *   cloud    在云端目录，云端有什么本机就有什么
 *   migrated 在导入目录，由视频迁移从云端搬下来（云端原片已删）
 *   local    在导入目录，从未上过云端（其他设备导入 / 上传）
 */
export type Provenance = 'cloud' | 'migrated' | 'local'

/** 列表项（网格用） */
export interface AssetDto {
  id: number
  type: AssetType
  filename: string
  dateTaken: string
  /** 日期双时间模型（新）：UTC 时刻与本地壁钟时间；旧后端可能缺省 */
  takenAtUtc?: string
  takenAtLocal?: string
  dateSource?: string
  dateConfidence?: string
  tzOffsetMinutes?: number | null
  /** 来源子树（2026-12-05）：筛选与「云端对齐检查」只处理 icloud */
  source: AssetSource
  /** 来源徽标三态（2026-12-08）：缩略图角标与详情「来源」行共用 */
  provenance: Provenance
  width: number | null
  height: number | null
  duration: number | null
  orientation: number | null
  gpsLat: number | null
  gpsLon: number | null
  /** 缓存版本号（F-03 修复）：源文件 mtimeMs。文件覆盖后 rev 变化 → 缩略图 URL 变化 → 浏览器强制拉新图 */
  rev: number
}

/** 详情项（含实况视频路径 + 前后邻居 id + 序号/总数） */
export interface AssetDetail extends AssetDto {
  liveVideo: string | null
  prevId: number | null
  nextId: number | null
  /** 前一邻居的缓存版本（file_mtime），预取/预热 URL 用；无邻居为 null */
  prevRev: number | null
  /** 后一邻居的缓存版本（file_mtime）：详情页预取下一张大图时拼一致 URL */
  nextRev: number | null
  /** 在全库倒序流中的序号（1-based，与照片墙滚动顺序一致） */
  position: number
  /** 全库资产总数（顶栏 "第 N / total 项"） */
  total: number
}

/** 资产信息面板数据（GET /api/assets/:id/info，实时解析原文件 EXIF/ffprobe） */
export interface AssetInfo {
  id: number
  type: AssetType
  filename: string
  /** 来源子树与三态徽标：与照片墙角标同一套判据（详情里写成一句人话） */
  source: AssetSource
  provenance: Provenance
  /** 拍摄时间（本地壁钟时间 + 偏移；来自 DB 统一解析结果） */
  takenAt: string | null
  takenAtUtc?: string | null
  /** 日期来源 / 置信度 / 原始值（信息面板透明化展示） */
  dateSource?: string
  dateConfidence?: string
  datePrecision?: string
  dateRaw?: string | null
  tzOffsetMinutes?: number | null
  /** 拍摄设备，如 "Apple iPhone X" */
  device: string | null
  /** 格式，如 HEIF / JPEG / MOV */
  format: string | null
  /** 镜头描述 */
  lens: string | null
  width: number | null
  height: number | null
  /** 视频时长（秒） */
  duration: number | null
  /** 文件大小（字节） */
  sizeBytes: number
  /** 百万像素（照片） */
  megaPixels: number | null
  iso: number | null
  /** 焦距（毫米） */
  focalLength: number | null
  /** 光圈值 */
  fNumber: number | null
  /** 快门（秒） */
  exposureTime: number | null
  /** 曝光补偿（EV） */
  exposureBias: number | null
  /** 视频编码 */
  codec: string | null
  /** 视频码率（bps） */
  bitRate: number | null
  gpsLat: number | null
  gpsLon: number | null
}

/** 分页响应（offset 跳页模式也复用同一结构） */
export interface PageResult {
  items: AssetDto[]
  nextCursor: string | null
  /** 本页在全局倒序流中的起始位置（跳页模式返回） */
  offset: number
}

/** 性能安全预设（机器级全局设置） */
export type PerformancePreset = 'auto' | 'conservative' | 'performance'

export interface PerformancePresetSummary {
  id: PerformancePreset
  total: number
  sharedMin: number
  sharedMax: number
  sharedInitial: number
  scanMax: number
  tasks: number
  heavy: number
  client: number
}

export interface ResourceSnapshot {
  preset: PerformancePreset
  tier: 'low' | 'medium' | 'high'
  cpuCores: number
  totalMemoryMb: number
  usableCores: number
  thumb: {
    total: number
    interactive: number
    backgroundInitial: number
    backgroundMin: number
    backgroundMax: number
    perJobThreads: number
  }
  heavy: { concurrency: number; ffmpegThreadsInteractive: number; ffmpegThreadsBackground: number }
  scan: {
    maxConcurrent: number
    walkConcurrency: number
    statConcurrency: number
    probeConcurrency: number
  }
  tasks: { maxConcurrent: number }
  client: { thumbConcurrency: number }
  uvThreadpoolSize: number
  overrides: string[]
}

export interface WaitStatSnapshot {
  count: number
  totalMs: number
  maxMs: number
  lastMs: number
}

export interface SchedulerSnapshot {
  totalCapacity: number
  interactiveReserved: number
  sharedCapacity: number
  sharedMin: number
  sharedMax: number
  scanMaxConcurrent: number
  thumbnailBackgroundMax: number
  running: { total: number; interactive: number; scan: number; thumbnailBackground: number }
  waiting: { total: number; interactive: number; scan: number; thumbnailBackground: number }
  waitMs: {
    interactive: WaitStatSnapshot
    scan: WaitStatSnapshot
    thumbnailBackground: WaitStatSnapshot
  }
  adaptive: {
    value: number
    min: number
    max: number
    lastSample: {
      eventLoopP99Ms: number | null
      freeMemoryRatio: number | null
      cpuBusyRatio?: number | null
    } | null
    lastSampledAt: number
    lastAdjustedAt: number
    healthyStreak: number
    sharedCapacity: number
  }
  heavy: { limit: number; running: number; waiting: number }
  tasks: { limit: number; running: number; waiting: number }
}

/** 库统计 */
export interface Stats {
  assets: number
  photos: number
  videos: number
  livePhotos: number
  /** 资产数据版本：只在真实变更（入库/删除/标记重复/迁移改行）时递增，无变化扫描不变 */
  dataVersion: number
  /** 库总体积（字节）。null = 后端正在后台计算（首次启动或任务刚结束，前端当前未消费） */
  totalBytes: number | null
  /** 库总体积（GB，1 位小数）。null 含义同上（前端当前未消费） */
  totalSizeGB: number | null
  /** 缩略图队列积压数（诊断用，前端当前未消费） */
  thumbQueue: number
  /** 后端缩略图并发预算（总槽位，兼容旧字段）；前端并发应读 resources.client.thumbConcurrency */
  thumbConcurrency: number
  /** 后端硬件资源画像与自适应槽位快照（/api/stats 下发） */
  resources?: ResourceSnapshot
  /** 实时调度快照（共享池 / 自适应采样 / 重型解码与长任务运行等待数） */
  scheduler?: SchedulerSnapshot
  thumbQueueMetrics: {
    /** 正在运行的任务总数（后台 + 交互） */
    running: number
    /** 正在运行的交互任务数（浏览中照片的生成请求） */
    interactiveRunning: number
    /** 排队等待的交互任务数 */
    interactiveWaiting: number
    /** 因客户端断开被跳过的请求累计数（F-02 轻量版） */
    cancelled: number
  }
  thumbnails: {
    status: 'idle' | 'preparing' | 'done'
    total: number
    processed: number
    completed: number
    pending: number
    failed: number
  }
  /** 已忽略失败项计数（F-07 系列）：浮层入口三态展示用 */
  ignoredThumbnails: number
  scan: {
    status: 'idle' | 'scanning' | 'done' | 'error'
    libraryId: number
    runId: number
    source: 'idle' | 'manual' | 'watcher' | 'startup' | 'switch' | 'import'
    totalFiles: number
    scannedFiles: number
    /** 本轮处理过的资产数（含签名未变直接跳过的老资产） */
    assetsFound: number
    /** 本轮**新增**入库的资产数；与 assetsFound 口径不同，别混用 */
    assetsAdded: number
    /** 本轮是否真的改动过资产数据（写入/修正或删除）；无变化扫描为 false */
    assetsChanged: boolean
    message: string
  }
  /** P0：当前激活库（status 组件展示库名/认证状态） */
  library: {
    id: number
    name: string
    account: string | null
    authStatus: 'none' | 'authed' | 'expired'
    lastSyncAt: string | null
  } | null
  /** P0：icloudpd 同步任务状态（同步按钮驱动源） */
  sync: SyncState
  /** 导入本地目录任务状态（ImportDialog 驱动源） */
  import: ImportState
  /**
   * 当前长任务（对齐检查 / 迁移 / 同步 / 导入 / 扫描里**最多一个**）。
   * `null` = 空闲。顶栏据此显示「正在同步 · 库名」——不提库名的话，
   * 多库环境下用户不知道该等哪一边。
   */
  task: {
    kind: JobKind
    libraryId: number | null
    libraryName: string | null
    message: string
  } | null
  /**
   * 各忙库的主导任务摘要（照片库卡片用；不是当前库也能显示）。
   * key 是库 id；空闲库不出现在这里。
   */
  libraryTasks: Record<number, LibraryTaskSummary>
}

/** 单库当前主导任务（与后端 core/jobs.ts 的 LibraryTaskSummary 同构） */
export interface LibraryTaskSummary {
  kind: JobKind
  status: 'running' | 'waiting_retry'
}

/**
 * 长任务种类（与后端 `core/jobs.ts` 的 `JobKind` 同集合）。
 *
 * 前端不用它做判断逻辑（除了「全部停止」那颗按钮的文案），只在类型上保证
 * `stats.task.kind` 与 `cancel-all` 返回的 `cancelled` 是同一套词。
 */
export type JobKind = 'import' | 'sync' | 'clouddiff' | 'migrate' | 'scan'

export interface ThumbnailFailure {
  id: number
  filename: string
  filePath: string
  type: AssetType
  error: string | null
  ignored: number
}

export interface ThumbnailFailuresResult {
  items: ThumbnailFailure[]
  activeCount: number
  ignoredCount: number
}

/** 月份分组（日期快速定位条数据源；offset = 该月首资产在倒序流中的全局位置） */
export interface MonthGroup {
  ym: string
  label: string
  count: number
  offset: number
  /** 该月代表缩略图资产 id（倒序首资产，后端 /api/dates 提供；缩略图导航条用） */
  thumbId?: number
  /** 该月代表缩略图的缓存版本（F-03：与后端 rev 联动，覆盖后月份小图自动刷新） */
  thumbRev?: number
}

/** 搜索结果（照片墙化分页）：匹配集视为一条倒序流，与 /api/assets?offset= 同构 */
export interface SearchResult {
  query: string
  /** 真实匹配总数（COUNT *，滚动条长度 + 「共 N 项」数据源） */
  total: number
  /** 匹配集月份分组（照片墙骨架：月份头行 + 行数/高度 + 日期跳转） */
  months: MonthGroup[]
  /** 当前页（匹配流从 offset 起的切片） */
  items: AssetDto[]
  offset: number
}

/** GridScroller 数据源接口：照片墙（assets store）与搜索结果（search store）共用。
 * 两个 store 均实现此接口，GridScroller 只依赖接口不依赖具体 store。
 * 选中集已独立为全局 selection store（审查 C-17），不再属于数据源接口。 */
export interface GridDataSource {
  /** 月份分组（倒序；骨架/月份头行/日期跳转数据源） */
  months: MonthGroup[]
  /** 总资产数（滚动条长度 + 「共 N 项」） */
  totalCount: number
  /** 已加载资产数（调试信息） */
  loadedCount: number
  /**
   * 正在删除的资产 id（渲染成「删除中」而不是从流里摘掉）。
   *
   * 刻意不影响 getRange 的返回长度：行内格子数由 rows[i] 的区间决定，
   * 少返回几个就会在那一行露出空白（整行被删时是一条贯穿的白带）。
   */
  pendingIds: ReadonlySet<number>
  /** 是否有请求进行中（工具栏提示） */
  loading: boolean
  /** 取 [start, end) 区间资产；缺页返回 null（渲染占位） */
  getRange(start: number, end: number): AssetDto[] | null
  /** 确保 [start, end) 已加载（幂等 + 并发去重） */
  ensureRange(start: number, end: number): void
  /** 初始化：拉月份骨架 + 首屏数据（幂等） */
  init(): Promise<void>
  /**
   * 以下为可选生命周期钩子（照片墙 assets store 实现，搜索 store 可不实现）：
   * 让数据源知道自己是当前可见视图以及视口落在哪些全局位置，刷新时只重拉可视页。
   */
  setActive?(active: boolean): void
  setVisibleRange?(start: number, end: number): void
  /** 重新可见时调用：隐藏期间若有数据变更，在这里补一次刷新 */
  resume?(): Promise<void> | void
}

/** 缩略图档位 */
export type ThumbSize = 'grid' | 'detail'

/* ============ P0 照片库同步（icloudpd） ============ */

/** 单一来源（iCloud 下载 / 本地导入）的照片与视频数 */
export interface SourceCounts {
  photos: number
  videos: number
}

/** 照片库（列表形态；account 已脱敏） */
export interface LibraryInfo {
  id: number
  name: string
  account: string | null
  authStatus: 'none' | 'authed' | 'expired'
  lastSyncAt: string | null
  createdAt: string
  active: boolean
  /** 照片根目录（展示用） */
  libraryRoot: string | null
  /** 缓存目录（展示用） */
  cacheDir: string | null
  /**
   * icloudpd 会话 cookie 目录（展示用）。
   * 阶段 4-C 起：只有库的主人能拿到值，共享给成员的库这里是 `null`
   * （凭据目录没有「给看一眼」的正当用途）。
   */
  cookieDir: string | null
  /** 这个库是不是当前账号自己建的（决定卡片显示「共享」标记） */
  ownedByMe?: boolean
  /** 库内照片数量（只读统计，来自该库 library.db；含实况照片） */
  photos: number
  /** 库内视频数量（不含实况附带视频） */
  videos: number
  /** 同一份统计快照里按来源拆分：iCloud 下载的部分 */
  icloud: SourceCounts
  /** 按来源拆分：本地导入的部分 */
  imported: SourceCounts
  /** 增量同步：连续 N 个已存在则停（默认 20） */
  untilFound: number
  /** 下载限量：0=全量不限 */
  recentLimit: number
  /** 详情大图缓存保留期（天）：超过 N 天没打开过就淘汰；0 = 永不自动清理 */
  detailCacheDays: number
}

export interface LibrariesResult {
  libraries: LibraryInfo[]
}

/** 认证会话状态（网页端自绘面板轮询） */
export interface AuthSession {
  stage: 'starting' | 'waiting_password' | 'waiting_code' | 'done' | 'error'
  hint: string
  message: string
  cookieDir: string
  /**
   * 已提交密码/验证码、正在等 icloudpd 确认结果（仅 GET /api/auth 与 /api/auth/input 返回）。
   * false = 本次提交已落定，可以再次输入；用来兜住「阶段没变、也没有错误文案」的情形
   * （典型：验证码输错后 icloudpd 退回验证码阶段并把错误写进页面）。
   */
  pending?: boolean
}

/** icloudpd 同步任务状态 */
export interface SyncState {
  status: 'idle' | 'running' | 'waiting_retry' | 'error' | 'cancelled' | 'done'
  /** downloading=拉取/等待重试中 | finalizing=下载已结束，正在做收尾全量扫描并恢复监听 */
  phase: 'idle' | 'downloading' | 'finalizing'
  /** 搬运期间目录监听已切换为落位采集模式（只做增量登记，不派发整库扫描） */
  watcherCollecting: boolean
  libraryId: number
  kind: 'full' | 'inc'
  message: string
  downloaded: number
  startedAt: string | null
  finishedAt: string | null
  /** 最近一次失败的分类（仅 error 终态有意义） */
  errorKind: 'network' | 'auth' | 'unknown' | null
  /** 等待第几次自动重试（1 起；0 = 不在等待重试） */
  retryAttempt: number
  /** 本轮等待序列的最大自动重试次数（0 = 无） */
  retryMax: number
  /** 下一次自动重试的时间点（ISO；前端据此倒计时） */
  retryAt: string | null
  /** icloudpd 原始输出（最近 N 行，环形缓冲，供前端「运行日志」展示） */
  log: string[]
}

/**
 * 同步任务状态（不含日志）。
 * `/api/library/:id/sync` 的 POST/GET/DELETE 都走后端的 publicState()，
 * 它刻意不返回 log（日志只在 /api/stats 里按 200 行截断带回）——
 * 所以那三个接口的实际形态比 SyncState 少一个 log 字段，
 * 前端写回快照时必须自己补上，不能直接当成完整 SyncState。
 */
export type SyncStateLite = Omit<SyncState, 'log'>

/* ============ 导入本地照片目录 ============ */

/** 单个导入失败项 */
export interface ImportFailure {
  /** 失败文件的源相对路径 */
  relPath: string
  reason: string
}

/** 导入任务状态（与后端 publicImportState 一一对应） */
/** 运行环境能力位（GET /api/env）：localAccess = 浏览器就跑在后端所在机器上 */
export interface EnvInfo {
  localAccess: boolean
}

export interface ImportState {
  status: 'idle' | 'running' | 'done' | 'error' | 'cancelled'
  /**
   * 导入阶段：copying = 归置文件并持续增量登记（可取消）；scanning = 收尾全量对账扫描
   * （不可取消，终态未写）。终态由后端在收尾全量对账结束后才写，否则会「显示导入完成但
   * 对账尚未结束」。
   */
  phase: 'idle' | 'copying' | 'scanning'
  libraryId: number
  source: 'local' | 'upload'
  mode: 'copy' | 'move'
  message: string
  totalFiles: number
  processedFiles: number
  skipped: number
  /** 落位后成功补写拍摄时间（EXIF）的文件数 */
  exifPatched: number
  /** 补写失败数（文件仍已导入，只是没写上时间） */
  exifFailed: number
  /** 需要补写但因缺少 exiftool 被整体跳过 */
  exifSkipped: number
  /** 补写成功但 mtime 还原失败（判重键损坏，重复导入会多出副本） */
  exifMtimeFailed: number
  failedCount: number
  failures: ImportFailure[]
  /** 已收到取消请求但流水线尚未收尾（大文件 cp 可能还要跑一阵） */
  cancelRequested: boolean
  /** 搬运期间目录监听已切换为落位采集模式（只做增量登记，不派发整库扫描） */
  watcherCollecting: boolean
  startedAt: string | null
  finishedAt: string | null
}

/* ============ 云端对齐检查（只清理本地 icloud，绝不写云端） ============ */

/** 对比分组：云端独有 / 本地独有（可清理）/ 待人工确认 */
export type CloudDiffGroup = 'cloudOnly' | 'localOnly' | 'review'

/** 待确认原因 */
export type ReviewReason = 'dir-drift' | 'duplicate' | 'live-pair-partial'

/** 任务状态（1s 轮询） */
export interface CloudDiffState {
  status: 'idle' | 'running' | 'done' | 'error' | 'cancelled'
  phase: 'idle' | 'scanning' | 'listing' | 'comparing' | 'saving'
  libraryId: number
  runId: string | null
  message: string
  /** 已解析的云端条目数 */
  cloudFiles: number
  /** 本地 icloud 文件数 */
  localFiles: number
  startedAt: string | null
  finishedAt: string | null
}

/** 报告摘要（完整列表走分页接口） */
export interface CloudDiffSummary {
  runId: string
  createdAt: string
  integrity: { ok: boolean; reasons: string[] }
  counts: {
    localFiles: number
    cloudFiles: number
    matched: number
    cloudOnly: number
    localOnly: number
    review: number
  }
}

export interface CloudOnlyItem {
  /** 归一化匹配键（小写），不要直接显示 */
  path: string
  /** 展示用路径（保留云端真实大小写）；旧报告没有这个字段，回落到 path */
  displayPath?: string
  filename: string
  dir: string
  kind: 'photo' | 'video'
  /** 从 YYYY/MM/DD 目录推断的日期 */
  dirDate: string | null
}

export type LocalDuplicateCause = 'icloudpd-exif-duplicate' | 'local-extra'

/** 云端同键精确认领后剩下的本地多余副本备注 */
export interface LocalDuplicateInfo {
  matchedFilename: string
  cause: LocalDuplicateCause
  summary: string
  note: string
}

export interface LocalOnlyItem {
  id: number
  path: string
  filename: string
  type: AssetType
  dateTaken: string
  size: number | null
  mtime: number | null
  liveVideo: string | null
  /** 仅「精确同名认领后剩下的同键副本」带 */
  duplicate?: LocalDuplicateInfo
}

export interface ReviewItem {
  id: number | null
  path: string
  filename: string
  reason: ReviewReason
  note: string
  cloudPath: string | null
}

/** 分组分页响应 */
export interface CloudDiffItemsResult {
  runId: string
  group: CloudDiffGroup
  total: number
  offset: number
  items: (CloudOnlyItem | LocalOnlyItem | ReviewItem)[]
}

export interface CloudDiffStatusResult {
  state: CloudDiffState
  report: CloudDiffSummary | null
}

/** 清理结果 */
export interface CloudDiffApplyResult {
  ok: boolean
  /** 磁盘文件与 DB 行都已清掉的条数 */
  deleted: number
  /** 报告里 size/mtime 与磁盘不一致（文件被换过）而跳过 */
  skipped: number
  failed: { id: number; path: string; code: string }[]
  remaining: number
}

/* ============ 视频迁移（iCloud 瘦身） ============ */

/** 候选：只来自 source=icloud 的视频 */
export interface MigrateCandidate {
  id: number
  filename: string
  filePath: string
  size: number
  dateTaken: string
  duration: number | null
  width: number | null
  height: number | null
  /** 预估落点（相对库根） */
  targetPath: string
  migratedBefore?: boolean
  /** 待补搬：云端原片已删，只剩本地这份没搬进导入目录（不再走云端核对） */
  fixup?: boolean
}

export interface MigrateProgress {
  movedCount: number
  movedBytes: number
  totalCount: number
  totalBytes: number
}

export interface MigrateCandidatesResult {
  total: number
  totalBytes: number
  pageBytes: number
  skippedNoDate: number
  items: MigrateCandidate[]
  progress: MigrateProgress
}

/** 预检结论；只有 ok 可迁移 */
export type MigrateVerdict =
  | 'ok'
  | 'cloud-missing'
  | 'cloud-size-mismatch'
  | 'cloud-ambiguous'
  | 'target-exists-same'
  | 'target-exists-diff'
  | 'local-changed'

export interface MigratePrecheckItem {
  id: number
  filename: string
  kind: MigrateVerdict
  detail?: string
}

export interface MigratePrecheckReport {
  runId: string
  createdAt: string
  okCount: number
  okBytes: number
  /** 本次真正跑了云端核对 / 直接命中已有结论 */
  checkedCount: number
  cachedCount: number
  items: MigratePrecheckItem[]
  exitCode: number | null
  summary: { deleted: number; notFound: number; failed: number; ambiguous: number } | null
}

export interface MigrateState {
  status: 'idle' | 'running' | 'done' | 'error' | 'cancelled'
  phase: 'idle' | 'prechecking' | 'deleting' | 'moving' | 'scanning'
  libraryId: number
  runId: string | null
  message: string
  total: number
  done: number
  current: string | null
  startedAt: string | null
  finishedAt: string | null
}

export interface MigrateLastBatch {
  batchId: string
  startedAt: string
  finishedAt: string | null
  moved: number
  failed: { id: number; filename: string; reason: string }[]
  cloudOnly: number
}

export interface MigrateStatusResult {
  state: MigrateState
  progress: MigrateProgress
  /** 结论汇总（逐条明细走 /api/migrate/verdicts） */
  verdicts: { ok: number; bad: number; total: number; updatedAt: number | null }
  lastBatch: MigrateLastBatch | null
  ledger: { movedCount: number; movedBytes: number; stuckCount: number; cloudDeletedCount: number }
  /** 待补搬明细（前 20 条，按容量降序）：云端已删、本地没搬成 */
  fixups: MigrateFixupList
  canMigrate: boolean
  libraryId: number
}

export interface MigrateFixupItem {
  id: number
  filename: string
  size: number
  /** 该条目云端被删的时刻（台账记录） */
  at: string
  error?: string
}

export interface MigrateFixupList {
  total: number
  totalBytes: number
  items: MigrateFixupItem[]
}

/** 详情大图缓存统计 */
export interface DetailCacheStats {
  count: number
  bytes: number
  /** 保留天数；0 = 自动清理已关闭 */
  retainDays: number
  libraryId: number | null
}

/* ============ 应用账号（阶段 4-C） ============ */

/** 可以安全回给前端的用户信息（后端永远不含密码哈希） */
export interface SessionUser {
  id: number
  /** 登录账号（字母或数字，登录用，不可改） */
  username: string
  /** 用户名 = 昵称（中文/英文/数字，只用于显示） */
  nickname: string | null
  /** 是否为那个唯一的超级管理员（数据库部分唯一索引保证只有一条 true） */
  isSuper: boolean
  /** 仍在使用旧版首启初始密码：界面据此显示修改提醒 */
  usesInitialPassword: boolean
}

export interface SessionInfo {
  /** null = 未登录。所有设备一视同仁，没有「本机免登录」 */
  user: SessionUser | null
  /** 全新安装且管理员尚未创建时为 true */
  setupRequired: boolean
  /** 首次设置页的非敏感预填值 */
  setupDefaults?: { username: string; nickname: string }
}

/** 管理台里的用户行：公开信息 + 聚合数 */
export interface AdminUser extends SessionUser {
  createdAt: string
  lastLoginAt: string | null
  libraryCount: number
  /** 名下所有库的文件占用合计（字节）：删账号前唯一能判断「会动到多少东西」的数字 */
  totalBytes: number
  /** 现在有没有人在用（单会话：设备数只可能是 0/1，没有信息量） */
  online: boolean
}

/** 管理台里的库行：只有聚合与状态，没有文件名、没有 cookie 目录 */
export interface AdminLibrary {
  id: number
  name: string
  account: string | null
  authStatus: 'none' | 'authed' | 'expired'
  lastSyncAt: string | null
  active: boolean
  photos: number
  videos: number
  /** 库内文件总占用（字节）：管理台按库汇总，不涉及文件名 */
  totalBytes: number
  icloud: SourceCounts
  imported: SourceCounts
}

/* ============ 补绑去重（3.5-15） ============ */

/**
 * 一条重复候选：同一张照片，一条来自 icloud/（同步下来的），
 * 一条来自 import/（之前本地导入的）。
 *
 * 路径不同就是两条记录（assets 的唯一键是 file_path），所以补绑 iCloud 之后
 * 照片墙会把同一张照片显示两遍 —— 这是这个功能存在的原因。
 */
export interface DuplicatePair {
  /** 被判为重复的那条（标记后从照片墙隐藏，文件不删） */
  dupId: number
  /** 保留展示的那条 */
  keepId: number
  filename: string
  dateTaken: string
  /** cid = 实况 UUID 精确命中；filename-date = 文件名 + 拍摄时间近似；manual = 已确认但对不上判据 */
  match: 'cid' | 'filename-date' | 'manual'
  dupPath: string
  keepPath: string
  dupSize: number | null
  keepSize: number | null
  /** 两侧来源：决定「删除副本」能不能点（删 import 侧只动本地，删 icloud 侧要连云端） */
  dupSource: 'icloud' | 'import'
  keepSource: 'icloud' | 'import'
}

/** 重复项三个计数（轻量接口 `GET /api/duplicates/counts` 与写操作返回共用） */
export interface DuplicateCountSummary {
  suspectedCount: number
  resolvedCount: number
  ignoredCount: number
}

/** `GET /api/duplicates`：待确认 / 已确认 / 已忽略三段 */
export interface DuplicateReview extends DuplicateCountSummary {
  items: DuplicatePair[]
  resolved: DuplicatePair[]
  ignored: DuplicatePair[]
}

/** 写操作的返回：只有计数，列表由调用方重新拉 */
export interface DuplicateCounts {
  ok: boolean
  suspectedCount: number
  resolvedCount: number
  ignoredCount: number
}
