/**
 * 扫描第 ②′ 段：实况 UUID 探测（阶段 3-8 从 `doRunScan` 拆出）
 *
 * 位置很关键：它在「配对」之前，因为 UUID 是配对的第一判据；它又在「入库」之前，
 * 因为读一次文件同时拿到标识与元数据，入库段不必再读第二遍。
 *
 * 成本控制是这一段唯一需要留意的地方：
 *   - 签名未变的已入库文件 → 直接用库里的 content_identifier，**零 IO**（稳态不开销）
 *   - 新增 / 内容变化的图片 → ExifTool 一次读取，元数据与实况 UUID 一起取
 *   - 新增 / 内容变化的视频 → 优先纯 JS 快路径（MP4/MOV/M4V）；解析失败、关键字段缺失
 *     或 L3 抽样熔断 → 退回 ffprobe（约 219ms/个）
 */
import { readImageMeta, readVideoFullMeta, type VideoFullMeta, type VideoMeta } from '../metadata/index.js'
import { readContentIdentifier } from '../metadata/exiftool.js'
import { probeMp4, validateMp4Probe } from '../metadata/mp4/index.js'
import { createLogger } from '../core/logger.js'
import { yieldToEventLoop } from '../core/async.js'
import { resourceProfile } from '../core/resources.js'
import { scanProgress } from './state.js'
import { manifestKey } from './manifest.js'
import type { ExistingMeta, ProbeCache, RawFile } from './types.js'

const log = createLogger('scanner')

/** 纯 JS mp4 解析模块支持的容器扩展名（大小写不敏感；其余视频格式直接 ffprobe） */
const FAST_PATH_VIDEO_EXTS = new Set(['.mp4', '.mov', '.m4v'])

/** 文件是否走纯 JS 快路径（只按扩展名判断，解析失败/字段缺失时函数内部再退 ffprobe） */
export function isFastPathVideoFile(fileName: string): boolean {
  const dot = fileName.lastIndexOf('.')
  return dot > 0 && FAST_PATH_VIDEO_EXTS.has(fileName.slice(dot).toLowerCase())
}

/**
 * 快路径结果是否足够完整：宽高、时长、拍摄时间三项核心字段缺一不可。
 *
 * 解析器只读 moov；遇到非标准文件可能只拿到一半字段（例如缺 tkhd 宽高或 mvhd 时间）。
 * 这类残缺结果直接入库后扫描会按签名跳过，用户永远看不到缺失字段被补回，
 * 因此宁可退一次 ffprobe 拿完整值。contentIdentifier 为空不算缺失（普通视频没有实况 UUID）。
 * `creationTimeKind === 'zero'` 是 mvhd 明确写了 0（ffprobe 同样读不到拍摄时间），
 * 属于文件的真实状态，不算残缺，否则这类文件每轮都会重探 ffprobe。
 */
export function hasCompleteFastPathMeta(vm: VideoMeta): boolean {
  return (
    vm.width != null &&
    vm.height != null &&
    vm.duration != null &&
    (vm.creationTime != null || vm.creationTimeKind === 'zero')
  )
}

/**
 * ffprobe 读失败时的占位（全空）。
 *
 * 仍然要写进 `probe.videoMeta`：入库段（`ingest.ts` 的 buildRow）对缓存未命中会
 * 再调一次 `readVideoMeta`，那时候等的还是同一次超时；这里放个空对象让它直接复用，
 * 一个坏文件只付一次 5s。
 */
const EMPTY_VIDEO_META: VideoMeta = {
  duration: null,
  width: null,
  height: null,
  creationTime: null,
  creationTimeKind: 'missing',
  appleCreationDate: null,
  hdr: null,
  contentIdentifier: null,
}

/**
 * ffprobe 结果能不能当「真值」用。不能时返回 null（= 这次探测失败）。
 *
 * 为什么不能直接用 `await readVideoMeta(...)` 的值：`readVideoFullMeta` 吞掉所有异常
 * （见它的注释），失败也返回一个对象，所以 `await ... .catch(() => null)` 里的
 * `.catch` **永远不会触发**——L3 复核据此把「ffprobe 超时」当成「ffprobe 读到了空值」，
 * 和纯 JS 的正确结果一比就判为不一致。实测（2026-12-15，240 个视频）那些被记成
 * 不一致的样本，无一例外都是 ffprobe 一侧全 null、纯 JS 一侧尺寸/时长/拍摄时间都对。
 *
 * 第二个条件同样重要：`ok` 为真但连尺寸和时长都没有（ffprobe 只读到容器壳，例如
 * 只剩 moov 的截断文件），拿它当基准会把纯 JS 的正确结果判成错。
 */
export function ffprobeTruth(full: VideoFullMeta): VideoFullMeta | null {
  if (!full.ok) return null
  return full.width != null || full.height != null || full.duration != null ? full : null
}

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
 * L3 抽样复核用：纯 JS 结果与 ffprobe 结果逐项对比，返回「不一致的字段」（空数组 = 全一致）。
 *
 * 返回字段名而不是布尔：这条日志是「解析器坏了」与「个别文件 ffprobe 读不到」的唯一区分依据。
 * 只写「不一致 1/13」时，拿到日志的人既不知道是哪个文件、也不知道差在哪一项，
 * 只能整库重扫去复现。
 *
 * 宽高按排序对比较（90°/270° 旋转时 tkhd 显示尺寸与 ffprobe 编码尺寸 W/H 互换）。
 * 时长容忍 ±1s：纯 JS 解析 mvhd（= ffprobe 的 stream.duration，精确值），而 ffprobe 的
 * format.duration 对 DJI 等非 Apple 视频走 elst 编辑列表**向上取整到整数秒**（6.59→7），
 * 差值恒 <1s。这不是解析错误——mvhd 反而更精确。拍摄时间容忍 ±1s（6 位 vs 3 位小数舍入）。
 */
/** 对比用真值可以额外带 ffprobe 裁剪后的显示尺寸（无裁剪时为 null） */
export type VideoTruthMeta = VideoMeta & {
  displayWidth?: number | null
  displayHeight?: number | null
}

function parseComparableTimestamp(value: string | null | undefined): number | null {
  const s = value?.trim()
  if (!s) return null
  // ffprobe 6 位小数只留 3 位；Apple 日期 +0800 时区偏移补冒号，兼容各运行时 Date.parse
  const normalized = s.replace(/(\.\d{3})\d+/, '$1').replace(/([+-]\d{2})(\d{2})$/, '$1:$2')
  const ms = Date.parse(normalized)
  return Number.isFinite(ms) ? ms : null
}

function sameTimestampWithin1s(a: string | null | undefined, b: string | null | undefined): boolean {
  const av = a?.trim() || null
  const bv = b?.trim() || null
  if (av == null || bv == null) return av == null && bv == null
  const at = parseComparableTimestamp(av)
  const bt = parseComparableTimestamp(bv)
  if (at != null && bt != null) return Math.abs(at - bt) <= 1000
  return av === bv
}

export function diffVideoMeta(a: VideoMeta, b: VideoTruthMeta): string[] {
  const diff: string[] = []
  if (a.contentIdentifier !== b.contentIdentifier) {
    diff.push(`实况标识 ${a.contentIdentifier ?? '空'} vs ${b.contentIdentifier ?? '空'}`)
  }
  const adim =
    a.width != null && a.height != null ? [a.width, a.height].sort((x, y) => x - y).join('x') : null
  const dimOf = (w: number | null | undefined, h: number | null | undefined): string | null =>
    w != null && h != null ? [w, h].sort((x, y) => x - y).join('x') : null
  // ffprobe 的 width/height 是编码尺寸；带 Frame Cropping 时裁后显示尺寸是另一种合法口径。
  // 真实文件里 tkhd 有的写编码尺寸（lib3 实况 874 个）、有的写裁后尺寸（lib1 实况 15 个），
  // 两种都算一致，只有都不匹配才判尺寸差异。
  const bCandidates = [dimOf(b.width, b.height), dimOf(b.displayWidth, b.displayHeight)].filter(
    (d): d is string => d != null,
  )
  const dimMatch =
    adim != null && bCandidates.length > 0
      ? bCandidates.includes(adim)
      : adim == null && bCandidates.length === 0
  if (!dimMatch) {
    const bText = bCandidates.length > 0 ? [...new Set(bCandidates)].join(' / ') : '空'
    diff.push(`尺寸 ${adim ?? '空'} vs ${bText}`)
  }
  if (a.duration != null && b.duration != null) {
    if (Math.abs(a.duration - b.duration) >= 1) diff.push(`时长 ${a.duration} vs ${b.duration}`)
  } else if ((a.duration == null) !== (b.duration == null)) {
    diff.push(`时长 ${a.duration ?? '空'} vs ${b.duration ?? '空'}`)
  }
  if (!sameTimestampWithin1s(a.creationTime, b.creationTime)) {
    diff.push(`拍摄时间 ${a.creationTime ?? '空'} vs ${b.creationTime ?? '空'}`)
  }
  if (!sameTimestampWithin1s(a.appleCreationDate, b.appleCreationDate)) {
    diff.push(`Apple 拍摄时间 ${a.appleCreationDate ?? '空'} vs ${b.appleCreationDate ?? '空'}`)
  }
  if (a.hdr != null && b.hdr != null && a.hdr !== b.hdr) {
    diff.push(`HDR ${a.hdr ? '是' : '否'} vs ${b.hdr ? '是' : '否'}`)
  }
  return diff
}

/** 签名是否与库里一致（size 与 mtime 都非空且相等）。老库签名为 NULL 时一律判「变了」。 */
export function signatureUnchanged(exist: ExistingMeta | undefined, f: RawFile): boolean {
  return exist != null && exist.size !== null && exist.size === f.size && exist.mtimeMs === f.mtimeMs
}

export interface ProbeOptions {
  /** 忽略所有签名复用，全部重新探测（手动强制重扫） */
  forceReprobe?: boolean
  /**
   * 未变化的实况伴生视频 → 库内已记录的 UUID（manifestKey → cid）。
   * 命中时跳过 ffprobe/ExifTool，避免每次扫描重复探测数千个伴生 MOV。
   */
  liveVideoCidHints?: ReadonlyMap<string, string | null>
  /** 增量登记等短任务：不改写 scanProgress（扫描进度只属于完整扫描） */
  silent?: boolean
}

interface ReusableCid {
  reusable: boolean
  cid: string | null
}

/** 某个文件的实况标识能否复用库内缓存（主资产按签名，伴生视频按清单签名 + UUID 提示）。 */
function reusableCidOf(
  f: RawFile,
  existingMeta: Map<string, ExistingMeta>,
  options: ProbeOptions,
): ReusableCid {
  if (options.forceReprobe) return { reusable: false, cid: null }
  const exist = existingMeta.get(f.relPath)
  if (signatureUnchanged(exist, f)) {
    return { reusable: true, cid: exist!.contentIdentifier }
  }
  const hints = options.liveVideoCidHints
  if (hints) {
    const key = manifestKey(f.relPath)
    if (hints.has(key)) return { reusable: true, cid: hints.get(key) ?? null }
  }
  return { reusable: false, cid: null }
}

/**
 * 跑完所有文件的探测，返回共用缓存。
 *
 * @param files        本轮待入库文件（已按目录日期排好）
 * @param existingMeta 已入库资产的元数据快照（签名未变则跳过 IO）
 * @param options      清单复用/强制重探选项
 */
export async function probeAll(
  files: RawFile[],
  existingMeta: Map<string, ExistingMeta>,
  options: ProbeOptions = {},
): Promise<ProbeCache> {
  /** 图片元数据缓存（仅探测过的文件有值；入库段优先用它） */
  const imageMeta = new Map<string, import('../metadata/index.js').ImageMeta>()
  /** 视频元数据缓存（同上；探测段读标识，入库段直接复用，同一个视频只读一遍） */
  const videoMeta = new Map<string, VideoMeta>()
  const cache: ProbeCache = {
    cidOf: new Map<string, string | null>(),
    imageMeta,
    videoMeta,
    metaSource: new Map<string, 'ffprobe' | 'container'>(),
  }

  let probed = 0
  const probeTotal = files.length
  // 扫描中途切库后 scanProgress 会换成新库状态；旧探测段只更新属于自己的进度。
  const ownerLibraryId = scanProgress.libraryId

  /** 图片「配对基名」集合（L2 判定是否存在同名静止帧） */
  const imageKeySet = buildImageKeySet(files)

  /** L3 抽样复核 + 熔断状态（只在快路径里读写） */
  let fastPathParsed = 0
  let fastPathSampled = 0
  let fastPathMismatch = 0
  let fastPathCircuitBroken = false

  /**
   * ffprobe 读不出来的文件（超时被 kill / 损坏）。
   *
   * 为什么要收集：这些视频会以「无尺寸、无时长、无 UUID」入库，而扫描是**按签名增量**的——
   * 文件不变就再也不会重试，用户看到的是「这个视频没有分辨率」且不知为何。
   * 扫描结束时汇总一条日志，至少让「有几个、是哪几个」落得下话。
   */
  const ffprobeFailed: string[] = []

  /** 视频走 ffprobe（现状路径），并记录 meta_source */
  const probeVideoViaFfprobe = async (f: RawFile): Promise<void> => {
    // 视频侧用 ffprobe 而不是 exiftool 单独探：ffprobe 的 format.tags 里白拿
    // com.apple.quicktime.content.identifier，而入库段本来就要靠它读尺寸/时长。
    // 单看探测这一步 exiftool(约 70ms) 比 ffprobe(约 219ms) 省，但两步合起来是
    // 70+219；合并后 219 一次到位。新库首扫万级视频，这一步能省十几分钟。
    const vm = ffprobeTruth(await readVideoFullMeta(f.absPath))
    if (vm) {
      videoMeta.set(f.relPath, vm)
      cache.cidOf.set(f.relPath, vm.contentIdentifier)
      cache.metaSource.set(f.relPath, 'ffprobe')
      return
    }
    // ffprobe 读不出来（超时被 kill / 文件损坏 / 二进制不可用）：退回 exiftool 单读标识，
    // 至少保住实况配对；其余元数据由入库段再试一次。
    //
    // 这条分支曾经是**死代码**：`await readVideoMeta(...)` 永不抛错（失败回全 null 对象），
    // 于是 `vm` 恒为真，永远走上面的成功分支，UUID 也就跟着一起丢了——
    // 库里有 3 个 `*_HEVC-*.MOV` 就是这样以「元数据全空」入库的（2026-12-15 核实）。
    log.info(`[scan] ffprobe 读不出 ${f.relPath}（超时或损坏），退回 exiftool 读实况标识`)
    ffprobeFailed.push(f.relPath)
    videoMeta.set(f.relPath, EMPTY_VIDEO_META)
    cache.cidOf.set(f.relPath, await readContentIdentifier(f.absPath))
    cache.metaSource.set(f.relPath, 'ffprobe')
  }

  /** 视频走纯 JS 快路径（MP4/MOV/M4V 默认路径），带 L1/L2/L3 三层防御；不通过即退回 ffprobe */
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
    const vm = validateMp4Probe(p)
    // 关键字段缺失（宽高/时长/拍摄时间）→ 半残结果不入库，退 ffprobe 拿完整值；
    // ffprobe 也读不到时由 probeVideoViaFfprobe 记录到 ffprobeFailed 并明确告警。
    // 10-bit 编码但容器没写 colr（colorUncertain）时，色彩可能在码流 SPS 里，
    // 不能默认当 SDR，退 ffprobe 拿 color_transfer 真值。
    if (!vm || p.colorUncertain || !hasCompleteFastPathMeta(vm)) {
      await probeVideoViaFfprobe(f)
      return
    }
    videoMeta.set(f.relPath, vm)
    cache.cidOf.set(f.relPath, vm.contentIdentifier)
    cache.metaSource.set(f.relPath, 'container')
    fastPathParsed++
    // L3 抽样复核：每轮首个结果 + 之后每 200 个抽 1 个额外跑 ffprobe 四项对比。
    // 增量扫描通常只有几个到几十个视频，保留「每轮首个」让解析器回归能在小批量里也被发现
    // （单个视频）：多花的 219ms 与原先整批走 ffprobe 持平，不会更慢。
    if (fastPathParsed === 1 || fastPathParsed % 200 === 0) {
      fastPathSampled++
      // `ffprobeTruth` 为 null = 这次 ffprobe 读不出东西（超时被 kill / 损坏），
      // **不代表纯 JS 结果错**，不参与不一致计数（原来的写法把这种情况算成不一致，
      // 一次超时就把整轮剩余视频全退回那条正在超时的慢路径）。
      const truth = ffprobeTruth(await readVideoFullMeta(f.absPath))
      if (!truth) {
        log.warn(`[scan] 复核抽样：ffprobe 读不出 ${f.relPath}（超时或损坏），本次跳过比对`)
      } else {
        const diff = diffVideoMeta(vm, truth)
        if (diff.length > 0) {
          fastPathMismatch++
          log.warn(
            `[scan] 纯 JS 与 ffprobe 不一致（${fastPathMismatch}/${fastPathSampled}）：${f.relPath} → ${diff.join('；')}`,
          )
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
  }

  /** 单个文件的探测（图片走 ExifTool / 视频走 ffprobe 或纯 JS），结果写进缓存 */
  const probeOne = async (f: RawFile): Promise<void> => {
    if (f.kind === 'image') {
      const meta = await readImageMeta(f.absPath)
      imageMeta.set(f.relPath, meta)
      cache.cidOf.set(f.relPath, meta.contentIdentifier)
      return
    }
    if (isFastPathVideoFile(f.fileName)) await probeVideoFast(f)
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
  const concurrency = Math.max(1, Math.min(resourceProfile.scan.probeConcurrency, files.length))
  let cursor = 0
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = cursor++
      if (index >= files.length) return
      const f = files[index]
      if (!f) return
      const reuse = reusableCidOf(f, existingMeta, options)
      if (reuse.reusable) {
        cache.cidOf.set(f.relPath, reuse.cid)
      } else {
        await probeOne(f)
      }
      probed++
      // 进度上报：探测是纯 IO 等待，新库首扫要连着跑十几分钟。
      // 计数直接写进 scannedFiles —— 界面胶囊（App.vue）和扫描弹窗都只读这个字段，
      // message 只有调试接口看得到。不喂的话界面一直停在「已检查 0 个文件」，
      // 看起来就是卡死（2026-11-05 实测：万级文件首扫，前 20 分钟毫无动静）。
      // 第一个文件完成就报一次：首个文件若是慢视频，至少能确认探测已开始，不必再等满 200 个。
      if (
        !options.silent &&
        (probed === 1 || probed % 200 === 0) &&
        scanProgress.libraryId === ownerLibraryId
      ) {
        scanProgress.scannedFiles = probed
        scanProgress.message = `读取实况标识 ${probed}/${probeTotal}`
        if (probed % 200 === 0) await yieldToEventLoop()
      }
    }
  }
  await Promise.all(Array.from({ length: concurrency }, () => worker()))

  if (ffprobeFailed.length > 0) {
    // 一次扫描结束只报一行：几万级首扫里逐个 warn 会刷屏，但完全不报又会让
    // 「某些视频没有分辨率/时长」变成无解释的现象。名单截断到 5 个，够定位即可。
    const sample = ffprobeFailed.slice(0, 5).join('，')
    log.warn(
      `[scan] ${ffprobeFailed.length} 个视频 ffprobe 读不出元数据（超时或损坏），已按「无尺寸时长」入库；` +
        `扫描按签名增量，文件不变不会再重试：${sample}${ffprobeFailed.length > 5 ? ' …' : ''}`,
    )
  }

  return cache
}
