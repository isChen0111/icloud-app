/**
 * 云端对齐检查：对比算法（纯函数）
 *
 * 为什么不按「文件名」直接比对：`IMG_0001` 在不同设备、不同年份会大量重复，
 * 只有「目录 + 基名」才在同一次 iCloud 导出里唯一。但目录也不是绝对可靠
 * （历史实测约 0.4% 的文件 EXIF 日期与目录日期不一致），所以分三级：
 *
 *   ① 同目录 + 同基名 + 同类型               → 确定同一项
 *   ② 同名多份，但「两侧数量相等且按字节数能一一区分」→ 确定同一项
 *   ③ 基名全局唯一、仅目录不同                → 待确认（目录漂移）
 *   ④ 其余同名多份 / 实况只匹配一半           → 待确认
 *   剩下的本地项 → 可清理；剩下的云端项 → 仅展示
 *
 * 这个文件不读磁盘、不查库，只吃两份清单，便于把每条规则钉进单测。
 */
import type {
  CloudOnlyItem,
  DiffCounts,
  LocalOnlyItem,
  ReviewItem,
} from './types.js'

/** 本地资产（来自 assets 表，source='icloud'） */
export interface LocalAssetInput {
  id: number
  /** 原始相对路径（反斜杠） */
  path: string
  filename: string
  type: 'photo' | 'video' | 'live'
  dateTaken: string
  size: number | null
  mtime: number | null
  liveVideo: string | null
  /**
   * 配对视频的字节数。assets 表只存主图的 `file_size`，实况视频没有独立行，
   * 所以由调用方现 stat 补进来。取不到就是 null —— 那这类实况会退回「待确认」，
   * 不猜。
   */
  liveVideoSize?: number | null
}

/** 云端清单项（相对路径，正斜杠） */
export interface CloudEntryInput {
  relPath: string
}

export interface MatchResult {
  counts: DiffCounts
  /** 因「同名但按字节数可区分」而被判为一致的文件数（仅供进度文案说明，不进 counts） */
  sizePaired: number
  groups: {
    cloudOnly: CloudOnlyItem[]
    localOnly: LocalOnlyItem[]
    review: ReviewItem[]
  }
}

/**
 * 基名归一：去扩展名 + 去 icloudpd 的去重后缀 `-<4+ 位数字>`。
 *
 * 去重后缀的来源：icloudpd 遇到「同名但本地已存在不同文件」时会改成
 * `IMG_0644-2233927.HEIC`（后缀是字节数）。这类文件必须能对上云端的原名，
 * 否则会被误判成「云端已删除」。
 *
 * **不剥 `_HEVC`**：实况视频在本地和云端都叫 `X_HEVC.MOV`，剥掉后会与静止帧
 * `X.HEIC` 撞同一个键，反而把「一张实况的两个文件」判成同名重复。
 */
export function baseName(filename: string): string {
  const dot = filename.lastIndexOf('.')
  const stem = dot > 0 ? filename.slice(0, dot) : filename
  return stem.replace(/-\d{4,}$/, '').toLowerCase()
}

/**
 * 从 icloudpd 的去重后缀里取出字节数：`IMG_0644-2233927.HEIC` → 2233927。
 *
 * 后缀的语义是「**被改名的那个文件自己**的字节数」，不是被占位那份的。所以
 * 「后缀 === 该文件真实 size」可以当作自证：证明这份文件确实是 icloudpd 因为
 * 「目标名已被另一个不同内容的文件占用」才改的名。下面按大小配对同名多份，
 * 判断依据就是这个等式，而不是凭后缀长得像。
 */
export function sizeSuffixOf(filename: string): number | null {
  const dot = filename.lastIndexOf('.')
  const stem = dot > 0 ? filename.slice(0, dot) : filename
  const m = /-(\d{4,})$/.exec(stem)
  return m ? Number(m[1]) : null
}

/** 规范化目录：统一正斜杠、小写、去掉首尾斜杠 */
export function normalizeDir(relPath: string): string {
  const posix = relPath.replace(/\\/g, '/')
  const slash = posix.lastIndexOf('/')
  const raw = slash >= 0 ? posix.slice(0, slash) : ''
  return raw.replace(/^\/+|\/+$/g, '').toLowerCase()
}

/** 归一化后的完整路径（小写 + 正斜杠） */
export function normalizePath(relPath: string): string {
  return relPath.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase()
}

/** 从 `2026/08/14` 这类目录推断日期；不符合约定返回 null */
export function dirDateOf(normalizedDir: string): string | null {
  const m = /^(\d{4})\/(\d{2})\/(\d{2})$/.exec(normalizedDir)
  if (!m) return null
  return `${m[1]}-${m[2]}-${m[3]}`
}

/**
 * 文件类型：只按扩展名分照片 / 视频（未知一律当照片）。
 *
 * 为什么类型要进匹配键：实况照片的配对视频**不一定带 `_HEVC` 后缀**，少数直接
 * 沿用主图名，于是 `X.HEIC` 与 `X.MOV` 去扩展名后撞同一个基名，云端那边也是
 * 两条同键 → 明明是一一对应的两个文件，却按「同名多份」进了待确认。
 * 类型进键之后，照片与视频各走各的键，这类误报消失；而「两张同名照片」
 * 仍然同键，该进待确认的照旧。
 */
export type FileKind = 'photo' | 'video'

export function kindOf(filename: string): FileKind {
  return /\.(mov|mp4|m4v|avi)$/i.test(filename) ? 'video' : 'photo'
}

/** 单个本地文件的匹配结论 */
type FileVerdict =
  | { kind: 'matched' }
  | { kind: 'missing' }
  | { kind: 'duplicate' }
  | { kind: 'drift'; cloudRel: string }

interface FileRef {
  relPath: string
  base: string
  dir: string
  /** `${dir}|${base}|${kind}`：类型进键，避免同名的主图与配对视频互相撞 */
  key: string
  kind: FileKind
  /** 文件字节数；null = 未知（那就不参与按大小配对） */
  size: number | null
  role: 'main' | 'live'
}

/** 本地路径的库内前缀：云端清单是相对探针目录的，不含 `icloud/` */
const ICLOUD_PREFIX = 'icloud/'

/**
 * 把一条路径拆成「可比较的目录 + 基名 + 键」。
 *
 * **必须剥掉本地的 `icloud/` 前缀**：本地路径是相对库根的
 * （`icloud\2026\08\14\X.HEIC`），而云端清单是相对探针目录的
 * （`2026/08/14/X.HEIC`）。不剥的话两边目录永远不相等，整库都会被判成
 * 「目录漂移」——这是这个功能最容易写错的一处，单测里专门有一条覆盖。
 */
function compareParts(relPath: string): { dir: string; base: string; kind: FileKind; key: string } {
  const normalized = normalizePath(relPath)
  const stripped = normalized.startsWith(ICLOUD_PREFIX) ? normalized.slice(ICLOUD_PREFIX.length) : normalized
  const slash = stripped.lastIndexOf('/')
  const dir = slash >= 0 ? stripped.slice(0, slash) : ''
  const filename = stripped.slice(slash + 1)
  const base = baseName(filename)
  const kind = kindOf(filename)
  return { dir, base, kind, key: `${dir}|${base}|${kind}` }
}

/** 目录漂移的锚点：基名 + 类型（只差目录时才允许跨目录对上） */
function baseKeyOf(base: string, kind: FileKind): string {
  return `${base}|${kind}`
}

function toFileRef(relPath: string, role: 'main' | 'live', size: number | null): FileRef {
  const { dir, base, kind, key } = compareParts(relPath)
  return { relPath, base, dir, key, kind, size, role }
}

/**
 * 「同名多份」能否靠字节数一一对上。
 *
 * 成立要同时满足：
 *  1. 每一份都有 size（否则分不清）；
 *  2. 各份 size **互不相同**（size 相同就是同一内容的两份，靠大小分不开）；
 *  3. 带 `-<数字>` 后缀的，后缀必须**等于它自己的 size**（自证是 icloudpd 改名产物，
 *     不是用户自己起的怪名字）；
 *  4. 不带后缀的至多一份（原名只有一份，剩下的都该是改名副件）。
 *
 * 四条都过，说明这一组是「同名但内容不同、而且规模恰好一一对应」，可以放心
 * 判一致；任何一条不满足就退回待确认，让人看一眼。
 */
function canPairByNameSize(refs: FileRef[]): boolean {
  if (refs.length < 2) return false
  const sizes = new Set<number>()
  let plain = 0
  for (const ref of refs) {
    if (ref.size === null || ref.size <= 0) return false
    if (sizes.has(ref.size)) return false
    sizes.add(ref.size)
    const name = ref.relPath.replace(/\\/g, '/').split('/').pop() ?? ''
    const suffix = sizeSuffixOf(name)
    if (suffix === null) {
      plain++
      continue
    }
    if (suffix !== ref.size) return false
  }
  return plain <= 1
}

/**
 * 执行对比。
 *
 * @param localAssets 本地 icloud 资产（一条 = 一个资产，实况含配对视频）
 * @param cloudEntries 云端清单（每个文件一条）
 */
export function matchCloudDiff(localAssets: LocalAssetInput[], cloudEntries: CloudEntryInput[]): MatchResult {
  // ---------- 索引云端 ----------
  const cloudByKey = new Map<string, CloudEntryInput[]>()
  const cloudByBase = new Map<string, CloudEntryInput[]>()
  for (const entry of cloudEntries) {
    const { base, kind, key } = compareParts(entry.relPath)
    const byKey = cloudByKey.get(key) ?? []
    byKey.push(entry)
    cloudByKey.set(key, byKey)
    // 跨目录兜底也按类型分开：同名照片与同名视频不是一回事
    const baseKey = baseKeyOf(base, kind)
    const byBase = cloudByBase.get(baseKey) ?? []
    byBase.push(entry)
    cloudByBase.set(baseKey, byBase)
  }

  // ---------- 索引本地 ----------
  const localFiles: FileRef[] = []
  for (const asset of localAssets) {
    localFiles.push(toFileRef(asset.path, 'main', asset.size))
    if (asset.liveVideo) localFiles.push(toFileRef(asset.liveVideo, 'live', asset.liveVideoSize ?? null))
  }
  const localByKey = new Map<string, FileRef[]>()
  const localBaseCount = new Map<string, number>()
  for (const f of localFiles) {
    const list = localByKey.get(f.key) ?? []
    list.push(f)
    localByKey.set(f.key, list)
    const baseKey = baseKeyOf(f.base, f.kind)
    localBaseCount.set(baseKey, (localBaseCount.get(baseKey) ?? 0) + 1)
  }

  /**
   * 已被匹配/判定占用的云端条目（归一化路径 → 占用条数）。
   *
   * **必须是计数而不是 Set**：实测 iCloud 里同名不同内容的两个文件，用
   * `--only-print-filenames` 到空探针目录时，会打印成**两条完全相同**的路径。
   * 用 Set 只能占掉其中一条，另一条会漏进「云端独有」，凭空多出一项不存在的差异。
   */
  const usedCloud = new Map<string, number>()
  const markUsed = (relPath: string): void => {
    const p = normalizePath(relPath)
    usedCloud.set(p, (usedCloud.get(p) ?? 0) + 1)
  }
  /** 进入待确认组的 `基名|类型`：这些对应的剩余云端项不再单独列进「云端独有」 */
  const reviewBases = new Set<string>()
  /** 已按大小配对计数过的键，避免同一键被多次 verdict 重复累计 */
  const sizePairedKeys = new Set<string>()
  let sizePaired = 0

  const verdictOf = (ref: FileRef): FileVerdict => {
    const sameKey = cloudByKey.get(ref.key) ?? []
    const localRefs = localByKey.get(ref.key) ?? []
    const localSameKey = localRefs.length

    // ① 一一对应
    if (sameKey.length === 1 && localSameKey === 1) {
      markUsed(sameKey[0].relPath)
      return { kind: 'matched' }
    }

    // ② 同名多份，但两侧数量相等且本地能靠字节数逐份区分 → 视为一一对应
    //    典型场景：iCloud 里两个不同设备拍的视频都叫 IMG_9710.MOV，下载时后一个
    //    被 icloudpd 改名为 IMG_9710-<字节数>.MOV。它们本来就是两份不同的文件，
    //    数量对得上就能配上，不必惊动用户。
    if (sameKey.length > 1 && sameKey.length === localSameKey && canPairByNameSize(localRefs)) {
      for (const e of sameKey) markUsed(e.relPath)
      if (!sizePairedKeys.has(ref.key)) {
        sizePairedKeys.add(ref.key)
        sizePaired += sameKey.length
      }
      return { kind: 'matched' }
    }

    // ③ 其余同名多份：分不清哪一份对应哪一份（数量不等，或大小也分不开）
    if (sameKey.length > 1 || (sameKey.length === 1 && localSameKey > 1)) {
      for (const e of sameKey) markUsed(e.relPath)
      return { kind: 'duplicate' }
    }

    // ④ 同目录没对上，再看「基名+类型」在别处是否唯一（目录漂移）
    const anchor = baseKeyOf(ref.base, ref.kind)
    const sameBase = cloudByBase.get(anchor) ?? []
    if (sameBase.length === 1 && (localBaseCount.get(anchor) ?? 0) === 1) {
      markUsed(sameBase[0].relPath)
      return { kind: 'drift', cloudRel: sameBase[0].relPath }
    }
    if (sameBase.length > 0) {
      for (const e of sameBase) markUsed(e.relPath)
      return { kind: 'duplicate' }
    }
    return { kind: 'missing' }
  }

  const localOnly: LocalOnlyItem[] = []
  const review: ReviewItem[] = []
  let matched = 0

  for (const asset of localAssets) {
    const mainRef = toFileRef(asset.path, 'main', asset.size)
    const mainVerdict = verdictOf(mainRef)
    const liveRef = asset.liveVideo ? toFileRef(asset.liveVideo, 'live', asset.liveVideoSize ?? null) : null
    const liveVerdict = liveRef ? verdictOf(liveRef) : null

    // 全匹配（实况两半都匹配）→ 一致
    if (mainVerdict.kind === 'matched' && (!liveVerdict || liveVerdict.kind === 'matched')) {
      matched++
      continue
    }

    // 恰好一半匹配 → 待确认。不能把整条当「云端已删除」：
    // 实况的主图与视频是同一次拍摄的两个文件，只删一半往往意味着同步中断或云端异常。
    if (liveVerdict && (mainVerdict.kind === 'matched' || liveVerdict.kind === 'matched')) {
      reviewBases.add(baseKeyOf(mainRef.base, mainRef.kind))
      const mainOk = mainVerdict.kind === 'matched'
      review.push({
        id: asset.id,
        path: asset.path,
        filename: asset.filename,
        reason: 'live-pair-partial',
        note: mainOk
          ? `实况只匹配到一半：主图在云端存在，配对视频${
              liveVerdict.kind === 'missing' ? '已不在云端' : '对不上（目录或同名多份）'
            }`
          : `实况只匹配到一半：配对视频在云端存在，主图${
              mainVerdict.kind === 'missing' ? '已不在云端' : '对不上（目录或同名多份）'
            }`,
        cloudPath:
          (mainOk ? liveVerdict.kind === 'drift' && liveVerdict.cloudRel : mainVerdict.kind === 'drift' && mainVerdict.cloudRel) ||
          null,
      })
      continue
    }

    // 主文件与配对视频都没有精确命中：有歧义进待确认，否则才允许清理
    const hasAmbiguity =
      mainVerdict.kind === 'duplicate' ||
      mainVerdict.kind === 'drift' ||
      liveVerdict?.kind === 'duplicate' ||
      liveVerdict?.kind === 'drift'
    if (hasAmbiguity) {
      reviewBases.add(baseKeyOf(mainRef.base, mainRef.kind))
      const cloudRel =
        mainVerdict.kind === 'drift'
          ? mainVerdict.cloudRel
          : liveVerdict?.kind === 'drift'
            ? liveVerdict.cloudRel
            : null
      const duplicate =
        mainVerdict.kind === 'duplicate' || liveVerdict?.kind === 'duplicate'
      review.push({
        id: asset.id,
        path: asset.path,
        filename: asset.filename,
        reason: duplicate ? 'duplicate' : 'dir-drift',
        note: duplicate
          ? '同名文件存在多份（本地或云端），无法确定哪一份被删除'
          : `本地有同名文件，但目录与云端不同（云端在 ${normalizeDir(cloudRel ?? '')}）`,
        cloudPath: cloudRel,
      })
      continue
    }

    // 两侧都没有：本地独有
    localOnly.push({
      id: asset.id,
      path: asset.path,
      filename: asset.filename,
      type: asset.type,
      dateTaken: asset.dateTaken,
      size: asset.size,
      mtime: asset.mtime,
      liveVideo: asset.liveVideo,
    })
  }

  // ---------- 剩余云端项 = 云端独有 ----------
  const cloudOnly: CloudOnlyItem[] = []
  for (const entry of cloudEntries) {
    const normalized = normalizePath(entry.relPath)
    // 按「剩余未占用条数」消费：同路径在清单里出现 2 次时，两条都要能被正确占用
    const remaining = usedCloud.get(normalized) ?? 0
    if (remaining > 0) {
      usedCloud.set(normalized, remaining - 1)
      continue
    }
    const filename = normalized.slice(normalized.lastIndexOf('/') + 1)
    const dir = normalizeDir(normalized)
    if (reviewBases.has(baseKeyOf(baseName(filename), kindOf(filename)))) continue
    cloudOnly.push({
      path: normalized,
      filename,
      dir,
      kind: kindOf(filename),
      dirDate: dirDateOf(dir),
    })
  }

  cloudOnly.sort((a, b) => a.path.localeCompare(b.path))
  localOnly.sort((a, b) => (a.dateTaken < b.dateTaken ? 1 : a.dateTaken > b.dateTaken ? -1 : b.id - a.id))
  review.sort((a, b) => a.path.localeCompare(b.path))

  const counts: DiffCounts = {
    localFiles: localFiles.length,
    cloudFiles: cloudEntries.length,
    matched,
    cloudOnly: cloudOnly.length,
    localOnly: localOnly.length,
    review: review.length,
  }

  return { counts, sizePaired, groups: { cloudOnly, localOnly, review } }
}
