/**
 * 扫描第 ②′ 段：实况 UUID 探测（阶段 3-8 从 `doRunScan` 拆出）
 *
 * 位置很关键：它在「配对」之前，因为 UUID 是配对的第一判据；它又在「入库」之前，
 * 因为读一次文件同时拿到标识与元数据，入库段不必再读第二遍。
 *
 * 成本控制是这一段唯一需要留意的地方：
 *   - 签名未变的已入库文件 → 直接用库里的 content_identifier，**零 IO**（稳态不开销）
 *   - 新增 / 内容变化的图片 → exifr 顺带取（MakerNote 就在同一个 EXIF 段里）
 *   - 新增 / 内容变化的视频 → ffprobe（219ms/个）；批量首扫走纯 JS 快路径（#5）
 */
import { readImageMeta, readVideoMeta, type VideoMeta } from '../metadata/index.js'
import { readContentIdentifier } from '../metadata/exifWrite.js'
import { probeMp4, validateProbe } from '../metadata/mp4Probe.js'
import { createLogger } from '../core/logger.js'
import { yieldToEventLoop } from '../core/async.js'
import { scanProgress } from './state.js'
import type { ExistingMeta, ProbeCache, RawFile } from './types.js'

const log = createLogger('scanner')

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
  const adim =
    a.width != null && a.height != null ? [a.width, a.height].sort((x, y) => x - y).join('x') : null
  const bdim =
    b.width != null && b.height != null ? [b.width, b.height].sort((x, y) => x - y).join('x') : null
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

/** 签名是否与库里一致（size 与 mtime 都非空且相等）。老库签名为 NULL 时一律判「变了」。 */
export function signatureUnchanged(exist: ExistingMeta | undefined, f: RawFile): boolean {
  return exist != null && exist.size !== null && exist.size === f.size && exist.mtimeMs === f.mtimeMs
}

/**
 * 跑完所有文件的探测，返回共用缓存。
 *
 * @param files        本轮待入库文件（已按目录日期排好）
 * @param existingMeta 已入库资产的元数据快照（签名未变则跳过 IO）
 */
export async function probeAll(
  files: RawFile[],
  existingMeta: Map<string, ExistingMeta>,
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

  /**
   * 批量/增量口径（#5）：批量首扫（待探测视频 >= FAST_PATH_MIN_VIDEOS）走纯 JS 快路径，
   * 日常增量一律走 ffprobe。未来新格式（新 iOS 改 meta 写法）的文件根本不会碰到纯 JS
   * 解析器，风险归零；增量只有几百个文件，ffprobe 本来就不慢。
   */
  const pendingVideoCount = files.filter(
    (f) => f.kind === 'video' && !signatureUnchanged(existingMeta.get(f.relPath), f),
  ).length
  const useFastPath = pendingVideoCount >= FAST_PATH_MIN_VIDEOS

  /** 图片「配对基名」集合（L2 判定是否存在同名静止帧） */
  const imageKeySet = buildImageKeySet(files)

  /** L3 抽样复核 + 熔断状态（只在快路径里读写） */
  let fastPathParsed = 0
  let fastPathSampled = 0
  let fastPathMismatch = 0
  let fastPathCircuitBroken = false

  /** 视频走 ffprobe（现状路径），并记录 meta_source */
  const probeVideoViaFfprobe = async (f: RawFile): Promise<void> => {
    // 视频侧用 ffprobe 而不是 exiftool 单独探：ffprobe 的 format.tags 里白拿
    // com.apple.quicktime.content.identifier，而入库段本来就要靠它读尺寸/时长。
    // 单看探测这一步 exiftool(约 70ms) 比 ffprobe(约 219ms) 省，但两步合起来是
    // 70+219；合并后 219 一次到位。新库首扫万级视频，这一步能省十几分钟。
    const vm = await readVideoMeta(f.absPath).catch(() => null)
    if (vm) {
      videoMeta.set(f.relPath, vm)
      cache.cidOf.set(f.relPath, vm.contentIdentifier)
      cache.metaSource.set(f.relPath, 'ffprobe')
      return
    }
    // ffprobe 失败（文件损坏 / 二进制不可用）：退回 exiftool 单读标识，
    // 至少保住实况配对；其余元数据由入库段再试一次。
    cache.cidOf.set(f.relPath, await readContentIdentifier(f.absPath))
    cache.metaSource.set(f.relPath, 'ffprobe')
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
    videoMeta.set(f.relPath, vm)
    cache.cidOf.set(f.relPath, vm.contentIdentifier)
    cache.metaSource.set(f.relPath, 'container')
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
      imageMeta.set(f.relPath, meta)
      cache.cidOf.set(f.relPath, meta.contentIdentifier)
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
  const concurrency = Math.max(1, Math.min(8, files.length))
  let cursor = 0
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = cursor++
      if (index >= files.length) return
      const f = files[index]
      if (!f) return
      const exist = existingMeta.get(f.relPath)
      if (signatureUnchanged(exist, f)) {
        cache.cidOf.set(f.relPath, exist!.contentIdentifier)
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
  await Promise.all(Array.from({ length: concurrency }, () => worker()))

  return cache
}
