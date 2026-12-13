/**
 * 目录扫描 + 实况配对 + 元数据入库（入库流水线）
 *
 * 流程：
 *  ① 递归遍历照片库，按扩展名分类 图片 / 视频
 *  ② 实况配对：同目录内配对基名相同的 图片+视频（对标 iCloudPD 的 suffix 命名策略）
 *     - HEIC 实况：IMG_1234.HEIC  ⇄  IMG_1234_HEVC.MOV
 *     - JPEG 实况：IMG_1234.JPG   ⇄  IMG_1234.MOV
 *  ③ 提取元数据（EXIF / ffprobe / 目录日期兜底）
 *  ④ UPSERT 入库，并把「待生成缩略图」的资产交给流水线队列
 *
 * 幂等性：以 file_path 为唯一键，重复扫描不会产生重复行。
 * 进度：progress 对象写入内存，/api/scan 可查询。
 */
import fs from 'node:fs'
import path from 'node:path'
import { config } from '../config.js'
import { getDb } from '../db/index.js'
import {
  readImageMeta,
  readVideoMeta,
  normalizeDate,
  parseDateFromDir,
  isTrustedDateDir,
  type ImageMeta,
  type VideoMeta,
} from '../metadata/index.js'
import { readContentIdentifier } from '../metadata/exifWrite.js'
import { probeMp4, validateProbe } from '../metadata/mp4Probe.js'
import { pairLiveAssets } from './pair.js'
import { pruneEmptyDateDirs } from './prune.js'
import { beginThumbnailBatch, enqueueAsset, resetThumbnailProgress } from '../pipeline/queue.js'
import { isCacheUsable, thumbCachePath } from '../pipeline/thumbnails.js'
import { toDateCompact, toLocalIso } from '../utils/date.js'
import { sourceOfRelPath } from '../utils/path.js'
import { createLogger } from '../core/logger.js'

const log = createLogger('scanner')

/** 支持的媒体扩展名（小写） */
const IMAGE_EXTS = new Set(['.heic', '.heif', '.jpg', '.jpeg', '.png', '.gif', '.tiff'])
const VIDEO_EXTS = new Set(['.mov', '.mp4', '.m4v', '.avi'])

/** 扫描触发来源 */
export type ScanSource = 'idle' | 'manual' | 'watcher' | 'startup' | 'switch' | 'import' | 'migrate'

/** 扫描进度（内存态，简单够用） */
export const scanProgress = {
  status: 'idle' as 'idle' | 'scanning' | 'done' | 'error',
  /** 本次扫描触发来源：手动 / 热监听 / 启动 / 切库 / 导入 */
  source: 'idle' as ScanSource,
  runId: 0,
  totalFiles: 0,
  scannedFiles: 0,
  assetsFound: 0,
  /**
   * 本轮**新增**入库的资产数（DB 里原本没有这个 file_path）。
   * 用来回答「这次扫描进去了多少」——`assetsFound` 是「本轮处理了多少」（含签名未变
   * 直接跳过的老资产），两者口径不同，别混用。
   * 已知小瑕疵：Windows 下纯大小写改名会让同一物理文件被算 1 个新增（旧行随后被
   * 删除对账清掉，净数量正确）。
   */
  assetsAdded: 0,
  livePairs: 0,
  message: '',
}

/** 单个待入库文件 */
interface RawFile {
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
 * 让出一次事件循环（R-19）：纯同步循环（stat 结果处理）分批插调用它，
 * 避免整库遍历期间把 HTTP 请求全部堵住。
 */
function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

/**
 * 递归遍历目录，保留已读文件并报告任何未能读取的目录。
 * 目录读取失败不会中断入库，但扫描结果不完整时不能用于删除对账。
 *
 * 「不完整」有三种来源，都必须计入 errors（R-03 修复）：
 *   ① readdir 失败（权限 / 文件被占用 / 目录刚被删）
 *   ② 符号链接或 Windows 目录联接：Dirent 的 isDirectory()/isFile() 都是 false，
 *      旧实现两个分支都不进 → 既不递归也不报错，其下资产会被删除对账判为孤儿
 *   ③ 链接目标不可读（stat 失败）
 * 本函数与 statSync 失败的白名单（见 runScan）共同保证：只有「明确确认已消失」
 * 的文件才会被删除对账清理。
 */
export interface WalkResult {
  files: string[]
  errors: string[]
  /**
   * `readdir` 返回 0 项的目录（绝对路径）。
   *
   * 顺带记录而不是事后二次遍历：遍历时本来就知道子项个数，收集的成本是零；
   * 事后再扫一遍目录树要多付一次全库 walk（万级目录）。
   * 扫描收尾用它清理空的日期目录，见 `scanner/prune.ts`。
   */
  emptyDirs: string[]
}

export async function walkDir(dir: string): Promise<WalkResult> {
  const result: WalkResult = { files: [], errors: [], emptyDirs: [] }
  let entries: fs.Dirent[]
  try {
    // R-19：原实现用 readdirSync，整库遍历期间事件循环被完全占满，端口还没 listen 时
    // 前端表现为「后端没起来」；改 fs.promises 后每次目录读取都会让出主线程。
    entries = await fs.promises.readdir(dir, { withFileTypes: true })
  } catch (err) {
    result.errors.push(`${dir}: ${(err as NodeJS.ErrnoException).code ?? (err as Error).message}`)
    return result
  }
  if (entries.length === 0) result.emptyDirs.push(dir)
  for (const entry of entries) {
    if (entry.name.startsWith('.') && entry.isDirectory()) continue // 忽略隐藏目录；文件再由媒体扩展名筛选
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      const child = await walkDir(full)
      result.files.push(...child.files)
      result.errors.push(...child.errors)
      result.emptyDirs.push(...child.emptyDirs)
    } else if (entry.isFile()) {
      result.files.push(full)
    } else if (entry.isSymbolicLink()) {
      // 符号链接 / Windows 目录联接：Dirent 的 isDirectory()/isFile() 都为 false。
      // 目录链接不跟随（避免环路与越界读到库外），但必须记入 errors → 本轮跳过删除对账；
      // 指向普通文件的链接正常收录（后续 sharp/exifr 读取时由操作系统跟随）。
      let linkStat: fs.Stats | null = null
      try {
        linkStat = await fs.promises.stat(full)
      } catch {
        linkStat = null
      }
      if (linkStat?.isFile()) {
        result.files.push(full)
      } else {
        const kind = linkStat?.isDirectory() ? '→ directory' : '（目标不可读）'
        result.errors.push(`${full}: symbolic link ${kind}`)
      }
    }
  }
  return result
}

/**
 * 计算删除对账要清理的孤儿资产 id（R-03 抽出的纯函数，便于单测守住不变量）。
 *
 * 「孤儿」的定义非常严格：遍历完整 + 本轮确实扫描过该文件所在目录 + 该路径既没被
 * 扫描到、也不是 stat 失败（无法确认存在性）。任何一项不确定都不删。
 *
 * @param dbRows      库内全部资产（id + 相对库根路径）
 * @param assetPaths  本轮扫描在磁盘上真实见到的资产路径
 * @param statFailed  本轮 stat 失败 / 无法确认存在性的路径（必须排除）
 * @param enabled     是否允许对账（SCAN_LIMIT>0 或遍历不完整 → false，一律不删）
 */
export function collectOrphanIds(
  dbRows: { id: number; file_path: string }[],
  assetPaths: Set<string>,
  statFailed: Set<string>,
  enabled: boolean,
): number[] {
  if (!enabled) return []
  const orphanIds: number[] = []
  for (const r of dbRows) {
    if (!assetPaths.has(r.file_path) && !statFailed.has(r.file_path)) orphanIds.push(r.id)
  }
  return orphanIds
}

export interface RunScanOptions {
  /**
   * 是否把待生成的缩略图入队预热（默认 true）。
   * R-20：cli-scan 加 --no-thumbs 时传 false —— 命令行进程扫完就退出，
   * 预热任务会被立即切断，不如直接不排队。
   */
  enqueueThumbnails?: boolean
}

/** 扫描串行链尾（见 runScan） */
let scanChain: Promise<void> = Promise.resolve()

/**
 * 全量同步入口（串行化包装，审查 C-05）。
 *
 * 扫描之间**必须互斥**：每次 `doRunScan` 都在开头拍一份目录快照，结束时按「快照里没有
 * 的 DB 行」做删除对账。两轮并行时，先开始的那轮用的是旧快照，会把后开始那轮才入库的
 * 文件判成孤儿 → 删 DB 行 + FTS + 缩略图缓存，而磁盘上的文件还在，下次重扫又以新 id
 * 复活、用户已忽略/失败的状态全丢。
 *
 * 触发源很多且彼此不知情：`/api/scan`、watcher 防抖、启动对账、切库、导入结束，
 * 所以互斥放在这里而不是各个调用点。排队的调用按到达顺序依次执行（watcher 防抖
 * 本身已合并突发事件，这里不再做二次合并，保持行为可预测）。
 *
 * 注意：返回的 Promise 拒绝语义与串行位置一致——排队中的一轮失败不影响后面排队的。
 *
 * @param source 触发来源：manual（手动/API）/ watcher（热监听）/ startup（启动对账）/ switch（切库）/ import（导入归置期间的周期扫描）
 */

/** 批量首扫启用纯 JS 快路径的待探测视频数阈值（#5）。低于此值（日常增量）一律走 ffprobe。 */
const FAST_PATH_MIN_VIDEOS = 1000

/** 实况基名：去扩展名 + 去 `_HEVC` + 去尾部 `-数字` 后缀（iCloud 重复文件），
 * 使 IMG_0644_HEVC-4070798.MOV / IMG_0644-2233927.HEIC / IMG_0644.HEIC 归一到 IMG_0644 */
function liveBaseName(fileName: string, kind: 'image' | 'video'): string {
  const dot = fileName.lastIndexOf('.')
  let base = dot > 0 ? fileName.slice(0, dot) : fileName
  if (kind === 'video') base = base.replace(/_HEVC/, '')
  return base.replace(/-\d+$/, '')
}

/**
 * 图片文件的「实况基名」全局集合（L2 判定是否存在同名静止帧）。
 * 全局不限目录：iCloud 偶尔把同一张实况的静止帧与视频归到不同日期目录，文件名配对
 * 那轮必须限目录，但 L2 只是「多退一次 ffprobe」的兜底，宁多勿漏（误退是安全的，漏退会配对错）。
 */
function buildImageKeySet(files: RawFile[]): Set<string> {
  const set = new Set<string>()
  for (const f of files) {
    if (f.kind !== 'image') continue
    set.add(liveBaseName(f.fileName, 'image'))
  }
  return set
}

/**
 * L3 抽样复核用：纯 JS 结果与 ffprobe 结果四项是否一致。
 * 宽高按排序对比较（90°/270° 旋转时 tkhd 显示尺寸与 ffprobe 编码尺寸 W/H 互换）。
 *
 * 时长容忍 ±1s：mp4Probe 读 mvhd（= ffprobe 的 stream.duration，精确值），而 ffprobe 的
 * format.duration 对 DJI 等非 Apple 视频走 elst 编辑列表**向上取整到整数秒**（6.59→7），
 * 差值恒 <1s。这不是解析错误——mvhd 反而更精确。拍摄时间容忍 ±1s（6 位 vs 3 位小数舍入）。
 */
function sameVideoMeta(a: VideoMeta, b: VideoMeta): boolean {
  if (a.contentIdentifier !== b.contentIdentifier) return false
  const adim = a.width != null && a.height != null ? [a.width, a.height].sort((x, y) => x - y).join('x') : null
  const bdim = b.width != null && b.height != null ? [b.width, b.height].sort((x, y) => x - y).join('x') : null
  if (adim !== bdim) return false
  if (a.duration != null && b.duration != null) {
    if (Math.abs(a.duration - b.duration) >= 1) return false
  } else if ((a.duration == null) !== (b.duration == null)) {
    return false
  }
  const at = a.creationTime ? Date.parse(a.creationTime) : null
  const bt = b.creationTime ? Date.parse(b.creationTime) : null
  const timeMatch = at != null && bt != null ? Math.abs(at - bt) <= 1000 : at == null && bt == null
  return timeMatch
}

export function runScan(
  source: Exclude<ScanSource, 'idle'> = 'manual',
  options: RunScanOptions = {},
): Promise<void> {
  const next = scanChain.then(
    () => doRunScan(source, options),
    // 上一轮失败也要继续跑这一轮（否则一次 error 会把后续扫描永久卡死）
    () => doRunScan(source, options),
  )
  // 链尾吞掉错误：只影响「排在它后面的」能否继续，本轮的拒绝仍通过 next 返回给调用方
  scanChain = next.then(
    () => undefined,
    () => undefined,
  )
  return next
}

/**
 * 实际扫描：遍历 + 配对 + 入库 + 删除对账。可重复调用（增量幂等）。
 *
 * 只由 runScan 调用——不要直接调用，否则绕过互斥（C-05）。
 *
 * 容错与断点续跑（审查 P1-B1）：
 *  - 整体 try/catch：任何异常都把 scanProgress 置为 error 并上抛，
 *    不再"半途静默崩溃、状态卡在 scanning"。
 *  - 增量续跑：已入库的 file_path 直接复用元数据（照片库是 iCloudPD
 *    只读快照，文件内容不变），中断后重跑只补新文件，无需全量重来。
 */
async function doRunScan(
  source: Exclude<ScanSource, 'idle'> = 'manual',
  options: RunScanOptions = {},
): Promise<void> {
  scanProgress.source = source
  scanProgress.runId++
  const db = getDb()
  scanProgress.status = 'scanning'
  scanProgress.message = '正在遍历目录…'
  scanProgress.totalFiles = 0
  scanProgress.scannedFiles = 0
  scanProgress.assetsFound = 0
  scanProgress.assetsAdded = 0
  resetThumbnailProgress()

  try {
  // ① 收集所有媒体文件
  const traversal = await walkDir(config.libraryRoot)
  const absPaths = traversal.files
  const traversalComplete = traversal.errors.length === 0
  if (!traversalComplete) {
    log.warn(`[scan] 目录遍历不完整，${traversal.errors.length} 个目录无法读取；本次将跳过删除对账`)
    for (const error of traversal.errors) log.warn(`[scan] 无法读取目录: ${error}`)
  }
  const allFiles: RawFile[] = []
  /**
   * stat 失败的文件（相对库根的路径）。R-03 修复：
   * 这些文件在磁盘上大概率仍然存在（只是瞬时不可读 / 被占用），因此
   *   - 本轮不参与入库（拿不到签名）
   *   - 必须从删除对账中排除，否则会被判为孤儿 → 删 DB 行 + FTS + 缩略图，
   *     文件还在、记录没了；下次重扫会以「新 id」复活，用户的忽略/失败状态全丢。
   */
  const statFailed = new Set<string>()
  let statIndex = 0
  for (const abs of absPaths) {
    // R-19：stat 是同步调用（比 promises 版快一个量级，20k 文件约 1~2 秒），
    // 单次耗时可忽略，但整轮连续执行仍会占住事件循环；每 200 个让出一次，
    // 前端轮询 /api/stats 与其它接口在扫描期间照常响应。
    if (++statIndex % 200 === 0) await yieldToEventLoop()
    const fileName = path.basename(abs).toLowerCase()
    const ext =
      path.extname(abs).toLowerCase() ||
      (IMAGE_EXTS.has(fileName) || VIDEO_EXTS.has(fileName) ? fileName : '')
    if (!IMAGE_EXTS.has(ext) && !VIDEO_EXTS.has(ext)) continue
    const relPath = path.relative(config.libraryRoot, abs)
    // F-03 修复：收集源文件签名（size + mtimeMs）。stat 是轻量元信息查询（不读内容），
    // 全库 2 万文件总计约 1~2 秒；stat 失败（文件瞬时不可读）跳过本文件，watcher 会再触发。
    let size = 0
    let mtimeMs = 0
    try {
      const st = fs.statSync(abs)
      size = st.size
      mtimeMs = Math.trunc(st.mtimeMs)
    } catch {
      statFailed.add(relPath)
      continue
    }
    allFiles.push({ relPath, absPath: abs, fileName: path.basename(abs), kind: IMAGE_EXTS.has(ext) ? 'image' : 'video', size, mtimeMs })
  }
  if (statFailed.size > 0) {
    // 只汇总一行，避免损坏目录下上千文件刷屏；具体路径交给删除对账白名单兜底
    log.warn(`[scan] ${statFailed.size} 个文件 stat 失败（本轮跳过入库与删除对账）`)
  }

  // iCloudPD 常用 YYYY/MM/DD 目录结构。优先处理目录日期较新的媒体，
  // 让最新年份更早入库；同一天与无日期路径保持遍历顺序稳定。
  const prioritizedFiles = allFiles
    .map((file, index) => ({ file, index, directoryDate: parseDateFromDir(file.relPath) }))
    .sort((a, b) => {
      if (a.directoryDate && b.directoryDate) {
        return b.directoryDate.localeCompare(a.directoryDate) || a.index - b.index
      }
      if (a.directoryDate) return -1
      if (b.directoryDate) return 1
      return a.index - b.index
    })
    .map(({ file }) => file)

  // 测试/调试用：限制扫描数量（SCAN_LIMIT 环境变量），验证管线时避免全量等待
  const files = config.scanLimit > 0 ? prioritizedFiles.slice(0, config.scanLimit) : prioritizedFiles
  scanProgress.totalFiles = files.length
  scanProgress.scannedFiles = 0

  // 已入库路径 → 现有元数据（增量续跑复用；配对修正时无需重新提取元数据）。
  // 注意：之前用 Set 直接 continue 跳过，会导致重扫时 type/live_video 配对修正
  // 永远不生效；改为 Map 后已入库资产也会执行 UPSERT（只更新 type/live_video）。
  interface ExistingMeta {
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
  }
  const existingMeta = new Map<string, ExistingMeta>()
  for (const r of db
    .prepare(
      `SELECT file_path, date_taken, width, height, duration, orientation, gps_lat, gps_lon, type, live_video, content_identifier, live_video_cid, file_size, file_mtime, meta_source, source FROM assets`,
    )
    .all() as {
    file_path: string
    date_taken: string | null
    width: number | null
    height: number | null
    duration: number | null
    orientation: number | null
    gps_lat: number | null
    gps_lon: number | null
    type: string
    live_video: string | null
    content_identifier: string | null
    live_video_cid: string | null
    file_size: number | null
    file_mtime: number | null
    meta_source: string | null
    source: string | null
  }[]) {
    existingMeta.set(r.file_path, {
      dateTaken: r.date_taken,
      width: r.width,
      height: r.height,
      duration: r.duration,
      orientation: r.orientation,
      gpsLat: r.gps_lat,
      gpsLon: r.gps_lon,
      type: r.type,
      liveVideo: r.live_video,
      contentIdentifier: r.content_identifier,
      liveVideoCid: r.live_video_cid,
      size: r.file_size,
      mtimeMs: r.file_mtime,
      metaSource: r.meta_source,
      source: r.source,
    })
  }

  /**
   * ②′ 实况 UUID 探测（③ 配对判据的前置步骤）
   *
   * 成本控制是这一段唯一需要留意的地方：
   *   - 签名未变的已入库文件 → 直接用库里的 content_identifier，**零 IO**（稳态不开销）
   *   - 新增 / 内容变化的图片 → exifr 顺带取（MakerNote 就在同一个 EXIF 段里）
   *   - 新增 / 内容变化的视频 → exiftool 常驻进程（70ms/个；ffprobe 要 spawn，219ms）
   *
   * 图片元数据在这里就解析了一次，缓存给 ③ 阶段复用，避免 exifr 对同一文件跑两遍。
   */
  const cidOf = new Map<string, string | null>()
  /** 图片元数据缓存（仅探测过的文件有值；③ 阶段优先用它） */
  const imageMetaCache = new Map<string, ImageMeta>()
  /** 视频元数据缓存（同上；②′ 探标识，③ 阶段直接复用，同一个视频只读一遍） */
  const videoMetaCache = new Map<string, VideoMeta>()
  /** 视频元数据来源（#5 L4）：'ffprobe' 或 'container'，写进 assets.meta_source 列 */
  const metaSourceMap = new Map<string, 'ffprobe' | 'container'>()
  let probed = 0
  const probeTotal = files.length

  /**
   * 批量/增量口径（#5）：批量首扫（待探测视频 >= FAST_PATH_MIN_VIDEOS）走纯 JS 快路径，
   * 日常增量一律走 ffprobe。未来新格式（新 iOS 改 meta 写法）的文件根本不会碰到纯 JS
   * 解析器，风险归零；增量只有几百个文件，ffprobe 本来就不慢。
   */
  const pendingVideoCount = files.filter((f) => {
    if (f.kind !== 'video') return false
    const exist = existingMeta.get(f.relPath)
    return !(exist != null && exist.size !== null && exist.size === f.size && exist.mtimeMs === f.mtimeMs)
  }).length
  const useFastPath = pendingVideoCount >= FAST_PATH_MIN_VIDEOS

  /** 图片「目录/配对基名」集合（L2 判定同目录是否存在同名静止帧） */
  const imageKeySet = buildImageKeySet(files)

  /** L3 抽样复核 + 熔断状态（只在快路径里读写） */
  let fastPathParsed = 0
  let fastPathSampled = 0
  let fastPathMismatch = 0
  let fastPathCircuitBroken = false

  /** 视频走 ffprobe（现状路径），并记录 meta_source */
  const probeVideoViaFfprobe = async (f: RawFile): Promise<void> => {
    // 视频侧用 ffprobe 而不是 exiftool 单独探：ffprobe 的 format.tags 里白拿
    // com.apple.quicktime.content.identifier，而 ③ 阶段本来就要靠它读尺寸/时长。
    // 单看探测这一步 exiftool(约 70ms) 比 ffprobe(约 219ms) 省，但两步合起来是
    // 70+219；合并后 219 一次到位。新库首扫万级视频，这一步能省十几分钟。
    const vm = await readVideoMeta(f.absPath).catch(() => null)
    if (vm) {
      videoMetaCache.set(f.relPath, vm)
      cidOf.set(f.relPath, vm.contentIdentifier)
      metaSourceMap.set(f.relPath, 'ffprobe')
      return
    }
    // ffprobe 失败（文件损坏 / 二进制不可用）：退回 exiftool 单读标识，
    // 至少保住实况配对；其余元数据由 ③ 阶段再试一次。
    cidOf.set(f.relPath, await readContentIdentifier(f.absPath))
    metaSourceMap.set(f.relPath, 'ffprobe')
  }

  /** 视频走纯 JS 快路径（#5），带 L1/L2/L3 三层防御；不通过即退回 ffprobe */
  const probeVideoFast = async (f: RawFile): Promise<void> => {
    // L3 熔断：不一致率超 1% 后本轮剩余全部退回 ffprobe
    if (fastPathCircuitBroken) {
      await probeVideoViaFfprobe(f)
      return
    }
    const p = await probeMp4(f.absPath)
    if (!p) {
      // 解析不出来（moov 不在头尾 / 文件损坏 / 非 ISO BMFF）→ 退 ffprobe
      await probeVideoViaFfprobe(f)
      return
    }
    // L2 定向兜底：存在同名静止帧（疑似实况伴生视频）但解析不出 UUID →
    // 单独退 ffprobe（新 iOS 把 UUID 换了键名/位置、或 iCloud 把 UUID 藏进 mdat 时，
    // 纯 JS 会漏掉这个 UUID；文件名配对对这些 -后缀 重复件本就失效，只能靠 UUID 救回来）
    if (p.contentIdentifier == null && imageKeySet.has(liveBaseName(f.fileName, 'video'))) {
      await probeVideoViaFfprobe(f)
      return
    }
    // L1 自洽校验：UUID 形态错（解析错位）→ 整文件退回；其余越界只置 null
    const vm = validateProbe(p)
    if (!vm) {
      await probeVideoViaFfprobe(f)
      return
    }
    videoMetaCache.set(f.relPath, vm)
    cidOf.set(f.relPath, vm.contentIdentifier)
    metaSourceMap.set(f.relPath, 'container')
    fastPathParsed++
    // L3 抽样复核：每 200 个纯 JS 结果抽 1 个额外跑 ffprobe 四项对比
    if (fastPathParsed % 200 === 0) {
      fastPathSampled++
      const truth = await readVideoMeta(f.absPath).catch(() => null)
      // truth 为 null 表示 ffprobe 读不了（超时/损坏），不代表纯 JS 结果错，不参与不一致计数
      if (truth && !sameVideoMeta(vm, truth)) {
        fastPathMismatch++
        // 不一致率 >1% → 熔断：本轮剩余全部退回 ffprobe
        if (fastPathMismatch / fastPathSampled > 0.01) {
          fastPathCircuitBroken = true
          log.warn(
            `[scan] 纯 JS 视频解析复核不一致率超过 1%（${fastPathMismatch}/${fastPathSampled}），本轮剩余视频退回 ffprobe`,
          )
        }
      }
    }
  }

  /** 单个文件的探测（图片走 exifr / 视频走 ffprobe 或纯 JS），结果写进缓存 */
  const probeOne = async (f: RawFile): Promise<void> => {
    if (f.kind === 'image') {
      const meta = await readImageMeta(f.absPath)
      imageMetaCache.set(f.relPath, meta)
      cidOf.set(f.relPath, meta.contentIdentifier)
      return
    }
    if (useFastPath) await probeVideoFast(f)
    else await probeVideoViaFfprobe(f)
  }

  /**
   * 并发跑探测队列。
   *
   * 这段全是「读一个文件、等一个外部进程 / 解析器」的串行等待，单线程跑满也只有
   * 8 文件/秒（新库首扫万级文件就是半小时）。开 8 路后基本线性降到几分钟。
   * 8 是经验值：与缩略图并发同档，8 个 ffprobe 子进程并行对 SSD/机械盘都是舒适区，
   * 再高就开始抢 IO、单文件反而变慢。
   */
  const probeConcurrency = Math.max(1, Math.min(8, files.length))
  let cursor = 0
  const probeWorker = async (): Promise<void> => {
    for (;;) {
      const index = cursor++
      if (index >= files.length) return
      const f = files[index]
      if (!f) return
      const exist = existingMeta.get(f.relPath)
      const unchanged =
        exist != null && exist.size !== null && exist.size === f.size && exist.mtimeMs === f.mtimeMs
      if (unchanged) {
        cidOf.set(f.relPath, exist.contentIdentifier)
      } else {
        await probeOne(f)
      }
      // 进度上报：探测是纯 IO 等待，新库首扫要连着跑十几分钟。
      // 计数直接写进 scannedFiles —— 界面胶囊（App.vue）和扫描弹窗都只读这个字段，
      // message 只有调试接口看得到。不喂的话界面一直停在「已检查 0 个文件」，
      // 看起来就是卡死（2026-11-05 实测：万级文件首扫，前 20 分钟毫无动静）。
      if (++probed % 200 === 0) {
        scanProgress.scannedFiles = probed
        scanProgress.message = `读取实况标识 ${probed}/${probeTotal}`
        await yieldToEventLoop()
      }
    }
  }
  await Promise.all(Array.from({ length: probeConcurrency }, () => probeWorker()))

  /** 该文件的实况内容标识（缺失一律视为 null，调用方不必再判 undefined） */
  const cidOfFile = (f: RawFile): string | null => cidOf.get(f.relPath) ?? null

  // ② 实况配对（UUID 优先、文件名兜底，判据与取舍见 scanner/pair.ts）
  const { assets, livePairs } = pairLiveAssets(files, cidOfFile)
  scanProgress.livePairs = livePairs

  // 进入 ③ 前把文案切走：否则会停在「读取实况标识 N/N」，让入库阶段看起来没开始
  scanProgress.message = '正在写入元数据…'

  // ③ 逐资产提取元数据 + ④ 入库
  // RETURNING id：UPSERT 后直接拿到主键，同步 FTS 索引（见下方 upsertFts）
  // F-03 修复：DO UPDATE 同时写入 file_size/file_mtime（签名列）。
  const insert = db.prepare(`
    INSERT INTO assets (file_path, type, filename, date_taken, width, height, duration, orientation, gps_lat, gps_lon, live_video, file_size, file_mtime, content_identifier, live_video_cid, meta_source, source)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(file_path) DO UPDATE SET
      type=excluded.type, filename=excluded.filename, date_taken=excluded.date_taken,
      width=excluded.width, height=excluded.height, duration=excluded.duration,
      orientation=excluded.orientation, gps_lat=excluded.gps_lat, gps_lon=excluded.gps_lon,
      live_video=excluded.live_video,
      file_size=excluded.file_size, file_mtime=excluded.file_mtime,
      content_identifier=excluded.content_identifier, live_video_cid=excluded.live_video_cid,
      meta_source=excluded.meta_source, source=excluded.source
    RETURNING id
  `)

  // FTS 同步：search_text 存小写文件名（搜索不区分大小写），date_taken 支持搜日期，
  // date_compact 为去标点日期（搜 "202409" 这类紧凑写法）。
  // INSERT OR REPLACE：按 rowid（=assets.id）覆盖旧行，增量重扫时索引保持一致。
  const upsertFts = db.prepare(
    `INSERT OR REPLACE INTO assets_fts(rowid, search_text, date_taken, date_compact)
     VALUES (?, lower(?), ?, ?)`,
  )

  // F-03 修复：源文件签名变化 → 缩略图状态重置 SQL（文件变了 = 新内容，清旧 error/ignored）
  const resetThumb = db.prepare(
    `UPDATE assets SET thumb_status='pending', thumb_error=NULL, thumb_ignored=0 WHERE id=?`,
  )
  // 复用分支里签名变化的 relPath（scanAll 里按 r[0] 匹配拿 id，事务内统一重置）
  const changedRelPaths = new Set<string>()
  const changedIds: number[] = []
  /** R-04：签名变了但元数据重新提取不到任何值（文件损坏/写入中）而回退旧值的数量 */
  let metaFallbackCount = 0

  const scanAll = db.transaction((rows: unknown[][]) => {
    for (const r of rows) {
      const { id } = insert.get(...r) as { id: number } // 数组展开为 16 个位置参数（注意：值不能是数组，better-sqlite3 会把数组值再展开）
      const dateTaken = r[3] as string
      upsertFts.run(id, r[2] as string, dateTaken, toDateCompact(dateTaken)) // filename → search_text（lower 由 SQL 处理），dateTaken + 紧凑日期（R-26：与启动回填共用同一实现）
      // F-03 修复：同路径源文件签名变化 → 状态置 pending（旧缩略图缓存随后统一删除）
      if (changedRelPaths.has(r[0] as string)) {
        resetThumb.run(id)
        changedIds.push(id)
      }
    }
  })

  const batch: unknown[][] = []
  for (const a of assets) {
    const absPath = a.image.absPath
    const fileCount = 1 + Number(a.liveVideo !== null)

    const isVideo = a.image.kind === 'video'
    // —— 图片：EXIF ——
    // —— 视频：ffprobe ——
    let type: 'photo' | 'video' | 'live' = a.image.kind === 'image' ? 'photo' : 'video'
    if (a.liveVideo) type = 'live'

    // —— 配对修正（本次修复重点）——
    // 已入库的文件：文件内容未变则复用现有元数据（iCloudPD 只读快照），
    // 但仍执行 UPSERT，让 type / live_video 按新的「目录+基名」配对结果修正，
    // 同时把之前因跨目录同名而漏掉的视频（现在是独立 video 或新 live）补进来。
    const exist = existingMeta.get(a.image.relPath)
    // F-03 + R-04：签名（size + mtime）与上次不同 = 同一路径已被换成别的文件：
    //   - 缩略图缓存必须失效（changedRelPaths → scanAll 内置 pending，末尾删缓存）
    //   - 元数据也不能再复用。旧实现只做了前者，覆盖同一路径的照片/视频后
    //     date_taken / 宽高 / 时长永远是旧值 → 排序位置错、网格宽高比错、详情信息错。
    const changed =
      exist != null &&
      exist.size !== null &&
      (exist.size !== a.image.size || exist.mtimeMs !== a.image.mtimeMs)
    const liveVideoRel = a.liveVideo ? a.liveVideo.relPath : null
    // 来源由路径派生（库内只有 icloud/ 与 import/ 两棵子树），每轮重算成本可忽略
    const source = sourceOfRelPath(a.image.relPath)
    if (exist && !changed) {
      /**
       * 稳态跳过写库（2026-11-03）：签名与磁盘一致、配对结果也和库里一致时，
       * 下面那 15 列写回去全是幂等空操作（元数据取自 exist 本身，size/mtime 相同），
       * 连带着 FTS 的 INSERT OR REPLACE 也是白写。大库稳态下每轮因此从
       * 「N 次 UPSERT + N 次 FTS 重写」降到「纯遍历 + stat」。
       *
       * 五个必须同时成立的条件，缺一不可：
       *  1. size / mtime 都非 NULL —— 老库（file_size 为 NULL 的历史行）的 changed 恒为
       *     false，它们**只能靠这条写库路径补写签名**。跳过就永远补不上，之后文件内容
       *     变化也永远检测不到（changed 恒 false）。
       *  2. type 一致 —— 配对结果每轮重算，跨目录 UUID 配对、MOV 增删都会变。
       *  3. live_video 一致 —— 同上。
       *  4/5. 两侧 UUID 一致 —— UUID 配对结果同样每轮重算，漏掉就是静默且不可自愈的错误。
       * 后四条是 15 列里唯一有「修正语义」的。
       */
      const skipWrite =
        exist.size !== null &&
        exist.mtimeMs !== null &&
        exist.type === type &&
        (exist.liveVideo ?? null) === liveVideoRel &&
        (exist.contentIdentifier ?? null) === cidOfFile(a.image) &&
        (exist.liveVideoCid ?? null) === (a.liveVideo ? cidOfFile(a.liveVideo) : null) &&
        // 来源列为 NULL 的历史行也要走一次写库（与 file_size 同理）：它是筛选的索引列，
        // 留着 NULL 会让这行在「只看 iCloud」下消失。
        exist.source === source
      if (skipWrite) {
        scanProgress.scannedFiles = Math.min(scanProgress.totalFiles, scanProgress.scannedFiles + fileCount)
        scanProgress.assetsFound++
        continue
      }
      batch.push([
        a.image.relPath,
        type,
        a.image.fileName,
        exist.dateTaken,
        exist.width,
        exist.height,
        exist.duration,
        exist.orientation,
        exist.gpsLat,
        exist.gpsLon,
        liveVideoRel,
        a.image.size,
        a.image.mtimeMs,
        cidOfFile(a.image),
        a.liveVideo ? cidOfFile(a.liveVideo) : null,
        exist.metaSource,
        source,
      ])
      scanProgress.scannedFiles = Math.min(scanProgress.totalFiles, scanProgress.scannedFiles + fileCount)
      scanProgress.assetsFound++
      if (batch.length >= 200) {
        scanAll(batch.splice(0))
      }
      continue
    }
    if (changed) changedRelPaths.add(a.image.relPath)

    let dateTaken: string | null = null
    let width: number | null = null
    let height: number | null = null
    let duration: number | null = null
    let orientation: number | null = null
    let gpsLat: number | null = null
    let gpsLon: number | null = null

    if (isVideo) {
      // ②′ 已 ffprobe 过这个视频（新增/签名变化的都在那轮读过），直接复用；
      // 缓存未命中是兜底（理论上不会发生，留作防御）。
      const vm = videoMetaCache.get(a.image.relPath) ?? (await readVideoMeta(absPath))
      duration = vm.duration
      width = vm.width
      height = vm.height
      dateTaken = normalizeDate(vm.creationTime)
      // 探测阶段用 exiftool 读 UUID；它不可用（被杀软拦、二进制缺失）时这里还有一次机会：
      // ffprobe 的输出本来就带 com.apple.quicktime.content.identifier，白拿。
      if (!cidOfFile(a.image) && vm.contentIdentifier) cidOf.set(a.image.relPath, vm.contentIdentifier)
    } else {
      // ②′ 探测阶段已经解析过这个文件（新增/签名变化的图片都在那轮读过），直接复用；
      // 缓存未命中才是真的一次额外解析（理论上不会发生，留作兜底）
      const im = imageMetaCache.get(a.image.relPath) ?? (await readImageMeta(absPath))
      dateTaken = normalizeDate(im.dateTaken)
      orientation = im.orientation
      gpsLat = im.gps?.lat ?? null
      gpsLon = im.gps?.lon ?? null
      width = im.width
      height = im.height
      // EXIF 拿不到尺寸时用 sharp 兜底（见 pipeline/thumbnails.ts 的 ensureSize）
    }

    // R-04：签名变化的文件重新提取。若提取结果「全空」（文件损坏、只写了一半、
    // 或该格式本来就没有 EXIF），不能把库里已有的一整套值抹成 null —— 回退旧值并计数。
    // 签名仍按新文件写入，避免下次扫描又把它当变化重提一次；
    // 真正写完后 watcher 会带新 mtime 再来一轮，那时就能正常提取。
    if (exist) {
      const freshUsable = isVideo
        ? duration != null || width != null || dateTaken != null
        : dateTaken != null || width != null || height != null || orientation != null || gpsLat != null
      if (!freshUsable) {
        dateTaken = exist.dateTaken
        width = exist.width
        height = exist.height
        duration = exist.duration
        orientation = exist.orientation
        gpsLat = exist.gpsLat
        gpsLon = exist.gpsLon
        metaFallbackCount++
      }
    }

    // 时间兜底链：EXIF/ffprobe → 目录 YYYY/MM/DD 与 mtime 印证 → 文件修改时间。
    // 目录兜底只对程序自己写出的子树生效（icloud/ 由 icloudpd 按 assetDate 建目录，
    // import/ 由导入按 resolveDate 结果建目录），见 metadata 的 isTrustedDateDir。
    // 「导入本地目录」不走这一环——用户目录结构多样不可信，由 import/resolveDate.ts
    // 用「EXIF/ffprobe → mtime」两环链单独处理（见 import/resolveDate.ts）。
    // 审查 2026-11-01：目录与 mtime 同源于 iCloud assetDate，两者同一天时优先用 mtime，
    // 恢复秒级精度（旧逻辑先目录后 mtime，会把无 EXIF 文件的时分秒丢成当天 00:00）；
    // 若不同天，说明 mtime 已被复制/编辑污染，退回「目录零点」保守处理。
    // 同次审查补充：白名单外的路径不采信目录。用户手动复制的目录树若恰好形如
    // YYYY/MM/DD（如备份日期），会把真实拍摄时间覆盖成目录日期。
    if (!dateTaken) {
      const dirDate = isTrustedDateDir(a.image.relPath) ? parseDateFromDir(a.image.relPath) : null
      try {
        const st = fs.statSync(absPath)
        const mtimeIso = toLocalIso(st.mtime)
        if (dirDate && mtimeIso && mtimeIso.slice(0, 10) === dirDate.slice(0, 10)) {
          dateTaken = mtimeIso
        } else if (dirDate) {
          dateTaken = dirDate
        } else if (mtimeIso) {
          dateTaken = mtimeIso
        }
      } catch {
        // 文件瞬时不可读（刚被移动/删除）：有目录日期就用目录；否则跳过本资产，下次重扫再试
        if (dirDate) {
          dateTaken = dirDate
        } else {
          log.warn(`[scan] 跳过不可读文件: ${a.image.relPath}`)
          scanProgress.scannedFiles = Math.min(scanProgress.totalFiles, scanProgress.scannedFiles + fileCount)
          continue
        }
      }
    }

    batch.push([
      a.image.relPath,
      type,
      a.image.fileName,
      dateTaken,
      width,
      height,
      duration,
      orientation,
      gpsLat,
      gpsLon,
      a.liveVideo ? a.liveVideo.relPath : null,
      a.image.size,
      a.image.mtimeMs,
      cidOfFile(a.image),
      a.liveVideo ? cidOfFile(a.liveVideo) : null,
      isVideo ? (metaSourceMap.get(a.image.relPath) ?? 'ffprobe') : null,
      source,
    ])
    scanProgress.scannedFiles = Math.min(scanProgress.totalFiles, scanProgress.scannedFiles + fileCount)
    scanProgress.assetsFound++
    // 只有走到这里才是真正的「新增一行」。不能在最前面用 !exist 计数：
    // 上面的时间兜底链里还有一条 stat 失败 → continue，那里并没有写库。
    if (!exist) scanProgress.assetsAdded++

    // 每 200 条批量提交一次（事务提升性能）
    if (batch.length >= 200) {
      scanAll(batch.splice(0))
    }
  }
  if (batch.length > 0) scanAll(batch)

  // F-03 修复：源文件签名变化 → 删除旧缩略图缓存（grid + detail）。
  // 状态已在 scanAll 事务内置 pending；缓存不删则 ensureThumbnail 命中旧文件直接返回、
  // 永远不重新生成。deleteAssetById 会删缓存，但这里只删缓存、保留资产行。
  if (changedIds.length > 0) {
    for (const id of changedIds) {
      for (const size of ['grid', 'detail'] as const) {
        // P2-2：单个缓存文件被占用（EPERM）不应中断整轮扫描——失败跳过，下次扫描/对账再清理
        try {
          fs.rmSync(thumbCachePath(size, id), { force: true })
        } catch (err) {
          log.warn(`[scan] 删除签名变化的缩略图缓存失败（跳过）: ${id}/${size}`, (err as Error).message)
        }
      }
    }
    log.info(`[scan] 源文件签名变化：${changedIds.length} 个资产的缩略图缓存已失效并重新入队`)
  }
  if (metaFallbackCount > 0) {
    // 只汇总一行：损坏目录/半写文件可能成批出现，逐条打会刷屏
    log.warn(`[scan] ${metaFallbackCount} 个签名变化的文件元数据提取为空，已保留库中原值`)
  }

  // ⑤ 删除对账（P2+-1）：磁盘文件集合 vs DB 资产集合
  //    磁盘上已消失的文件 → 删资产记录 + FTS 索引 + 缩略图缓存，
  //    保证手动删文件/移动目录后照片墙不再显示"已不存在的图"。
  //    ⚠ 只删「明确确认已消失」的文件（R-03 修复；旧注释声称 stat 失败不会误删，但与实现相反）：
  //      - 目录遍历不完整（readdir 失败 / 符号链接目录）→ traversalComplete=false，整轮跳过对账
  //      - 单个文件 stat 失败 → 记入 statFailed 白名单，跳过这些 path 的孤儿判定
  //      - 实况视频缺失但主图还在的行不删（配对阶段已降级为 photo）
  // SCAN_LIMIT 只用于调试/验证，当前文件集合不完整时不能做删除对账。
  // 以配对后的主资产路径对账，而非原始媒体路径。实况 MOV 虽仍存在于磁盘，
  // 但已作为照片资产的 live_video 附件；若它此前曾以独立视频入库，应清掉旧记录。
  const assetPaths = new Set(assets.map((asset) => asset.image.relPath))
  const dbRows = db.prepare(`SELECT id, file_path FROM assets`).all() as { id: number; file_path: string }[]
  const orphanIds = collectOrphanIds(
    dbRows,
    assetPaths,
    statFailed,
    config.scanLimit <= 0 && traversalComplete,
  )
  const orphanSet = new Set(orphanIds)
  if (orphanIds.length > 0) {
    const delTx = db.transaction((ids: number[]) => {
      for (const id of ids) deleteAssetById(id)
    })
    delTx(orphanIds)
    log.info(`[scan] 删除对账：清理 ${orphanIds.length} 个已不存在于磁盘的资产`)
  }

  // ⑤.5 清理空的日期目录（icloud/YYYY/MM/DD、import/YYYY/MM/DD）
  //
  // 只在本轮「遍历完整」且「没有 SCAN_LIMIT 截断」时做 —— 与删除对账同一条件。
  // 理由相同：遍历不完整时看到的「空目录」可能只是没读进去，删了就是误删。
  // 动作本身是 rmdir（非空必失败），所以即使期间有文件写进来也删不掉东西。
  //
  // 副作用：删目录会触发 watcher 的 unlinkDir → 排一轮新的增量扫描。
  // 那轮发现没有空目录就结束，幂等无害；不为它引入「忽略自己造成的变更」这类状态标志。
  if (config.scanLimit <= 0 && traversalComplete && traversal.emptyDirs.length > 0) {
    const pruned = pruneEmptyDateDirs(config.libraryRoot, traversal.emptyDirs)
    if (pruned.length > 0) {
      const head = pruned.slice(0, 5).join('、')
      const more = pruned.length > 5 ? ` 等 ${pruned.length} 个` : ''
      log.info(`[scan] 清理空日期目录：${head}${more}`)
    }
  }

  // ⑥ 清理孤儿缩略图：缓存目录里 id 已不属于任何资产的 .webp（含 in-flight 竞态遗留）
  const validIds = new Set<number>()
  for (const r of dbRows) if (!orphanSet.has(r.id)) validIds.add(r.id)
  cleanOrphanThumbs(validIds)

  // ⑦ 扫描完成且删除对账结束后，统计真实待处理/失败预览图并启动后台队列。
  // —— 缓存对账（F-07 系列修复）——
  // grid 缩略图已存在但 DB 仍 pending 的资产直接标记 done：ensureThumbnail 命中缓存时
  // 只返回文件、不写 DB，若状态曾丢失（早期生成成功但进程在写库前退出等）会永远卡在
  // pending → beginThumbnailBatch 的 preparing 永不收敛（前端 99% 转圈）。
  // 对账以缓存文件为权威补齐状态，再统计真正缺缓存的入队。
  const pendingThumbs = db
    .prepare(`SELECT id, file_path, type, live_video FROM assets WHERE thumb_status = 'pending'`)
    .all() as { id: number; file_path: string; type: string; live_video: string | null }[]
  const reconcileDone = db.prepare(
    `UPDATE assets SET thumb_status='done', thumb_error=NULL WHERE id=? AND thumb_status='pending'`,
  )
  let reconciled = 0
  for (const r of pendingThumbs) {
    if (isCacheUsable(thumbCachePath('grid', r.id))) {
      reconcileDone.run(r.id)
      reconciled++
    }
  }
  if (reconciled > 0) {
    log.info(`[scan] 缓存对账：${reconciled} 个资产缩略图已存在，状态补记为 done（未入队）`)
  }
  const realPendingThumbs = db
    .prepare(`SELECT id, file_path, type FROM assets WHERE thumb_status = 'pending'`)
    .all() as { id: number; file_path: string; type: string }[]
  if (options.enqueueThumbnails === false) {
    log.info(`[scan] 跳过缩略图预热入队（--no-thumbs）：${realPendingThumbs.length} 个待生成`)
  } else {
    beginThumbnailBatch()
    for (const r of realPendingThumbs) {
      enqueueAsset({ id: r.id, type: r.type as 'photo' | 'video' | 'live' })
    }
  }

  scanProgress.status = 'done'
  const added = scanProgress.assetsAdded
  const addedText = added > 0 ? `，新增 ${added} 个` : ''
  scanProgress.message = traversalComplete
    ? `扫描完成：共 ${scanProgress.assetsFound} 个媒体资产${addedText}，${livePairs} 个实况照片`
    : `扫描完成但目录遍历不完整：共 ${scanProgress.assetsFound} 个媒体资产${addedText}，${livePairs} 个实况照片；已跳过删除对账`
  log.info(scanProgress.message)
  } catch (err) {
    // 容错：任何异常都收敛为可查询的 error 状态并上抛（/api/scan 的 catch 会接到）
    scanProgress.status = 'error'
    scanProgress.message = `扫描失败：${(err as Error).message}`
    log.error('[scan] failed:', err)
      throw err
  }
}


/**
 * 删除一个资产：DB 行 + FTS 索引 + 缩略图缓存。
 * 供删除对账与后续客户端删除 API 复用。
 * 注意：缩略图队列 in-flight 恰好写出的文件会留一个孤儿 webp，
 * 由下次对账的 cleanOrphanThumbs 兜底清理。
 */
export function deleteAssetById(id: number): void {
  const db = getDb()
  for (const size of ['grid', 'detail'] as const) {
    fs.rmSync(thumbCachePath(size, id), { force: true })
  }
  db.prepare(`DELETE FROM assets_fts WHERE rowid = ?`).run(id)
  db.prepare(`DELETE FROM assets WHERE id = ?`).run(id)
}

/**
 * 清理废弃的 blur 缓存和孤儿缩略图：cache/thumbs/<size>/ 下 id 已不存在于资产表的 .webp 文件。
 * 目录不存在（从未生成过该档）时静默跳过。
 */
function cleanOrphanThumbs(validIds: Set<number>): void {
  const legacyBlurDir = path.join(config.cacheDir, 'thumbs', 'blur')
  try {
    fs.rmSync(legacyBlurDir, { recursive: true, force: true })
  } catch (err) {
    log.warn(`[scan] 清理已废弃的 blur 缩略图缓存失败: ${legacyBlurDir}`, err)
  }

  for (const size of ['grid', 'detail'] as const) {
    const dir = path.join(config.cacheDir, 'thumbs', size)
    let names: string[] = []
    try {
      names = fs.readdirSync(dir)
    } catch {
      continue // 目录不存在：还没生成过该档
    }
    for (const name of names) {
      if (!name.endsWith('.webp')) continue
      const id = Number(name.slice(0, -'.webp'.length))
      if (!Number.isInteger(id) || !validIds.has(id)) {
        // P2-2：单个孤儿缓存被占用（EPERM）不应中断整轮扫描——失败跳过，下次对账再清理
        try {
          fs.rmSync(path.join(dir, name), { force: true })
          log.info(`[scan] 清理孤儿缩略图: ${size}/${name}`)
        } catch (err) {
          log.warn(`[scan] 清理孤儿缩略图失败（跳过）: ${size}/${name}`, (err as Error).message)
        }
      }
    }
  }
}