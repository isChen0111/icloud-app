/**
 * 云端对齐检查：对比算法（纯函数）
 *
 * 判定只在**同一个目录内**做，不跨目录比名字。
 *
 * `IMG_0001` 在不同设备、不同年份会大量重复，一个上万张的库里「同基名、不同目录」
 * 出现几十上百次是常态。所以判定单位是「目录 + 基名 + 类型」，名字出了这个目录
 * 就没有意义：
 *
 *   ① 同目录 + 同基名 + 同类型，两侧各一份       → 确定同一项
 *   ② 同目录同名多份，但「两侧份数相等且按字节数能一一区分」→ 确定同一项
 *   ③ 同目录同名多份，其余情况                   → 待确认（真歧义，只算这一个目录里的）
 *   ④ 同目录云端没有                             → 本地独有（可清理）
 *   ④' 云端同键仅 1 份、本地同键多份且恰好一份与云端精确同名 → 认领这一份为一致，
 *      其余本地同键文件→ 本地独有（多余副本，带备注；不误报成待确认）
 *
 * ④' 针对上游 iCloudPD 的已知判断缺陷：旧版同步曾固定传 `--set-exif-datetime`，给缺日期
 * JPEG 补写 EXIF 会让本地文件变小；下次同步按「文件名 + 大小」识别已下载文件时
 * 大小对不上，上游只容错「本地变大 0~1024 字节」，没覆盖「变小」，于是被误判成
 * 另一张照片而重下为 `原名-<云端大小>.JPG`，再补写 EXIF 后又与原名文件字节级相同。
 * 云端本来只有 1 份，精确同名那份认领云端项，剩下那个 -数字 副本只是本地多余副本。
 *
 * 曾经还有一条「基名全局唯一、仅目录不同 → 目录漂移」的跨目录兜底，已经删除：
 * 同名密集的库里它几乎永远不成立，只会把「云端没有这一份」误升级成「同名多份」，
 * 让真正的差异淹没在噪音里。跨目录按名字配对本质是猜，而这个功能不允许猜。
 *
 * 这个文件不读磁盘、不查库，只吃两份清单，便于把每条规则钉进单测。
 */
import type { CloudOnlyItem, DiffCounts, LocalDuplicateInfo, LocalOnlyItem, ReviewItem } from './types.js'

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

/** 本地路径的库内前缀：云端清单是相对探针目录的，不含 `icloud/` */
const ICLOUD_PREFIX = 'icloud/'

/** 剥掉本地 `icloud/` 前缀后的归一化路径（用于与云端相对路径做精确同名比较） */
function cloudRelativePath(relPath: string): string {
  const normalized = normalizePath(relPath)
  return normalized.startsWith(ICLOUD_PREFIX) ? normalized.slice(ICLOUD_PREFIX.length) : normalized
}

/** 路径最后一段（保留原始大小写） */
function filenameOf(relPath: string): string {
  const posix = relPath.replace(/\\/g, '/')
  return posix.slice(posix.lastIndexOf('/') + 1)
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

/** 云端同键仅 1 份、本地恰好一份精确同名时，对应的认领信息 */
interface ExactNameClaim {
  /** 本地那一份精确同名文件的原始相对路径 */
  canonicalPath: string
  canonicalSize: number | null
  /** 云端原文件名（保留真实大小写） */
  matchedFilename: string
  cloudEntry: CloudEntryInput
}

/** 单个本地文件的匹配结论 */
type FileVerdict =
  { kind: 'matched' } | { kind: 'missing' } | { kind: 'duplicate' } | { kind: 'extra'; claim: ExactNameClaim }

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

/**
 * 把一条路径拆成「可比较的目录 + 基名 + 键」。
 *
 * **必须剥掉本地的 `icloud/` 前缀**：本地路径是相对库根的
 * （`icloud\2026\08\14\X.HEIC`），而云端清单是相对探针目录的
 * （`2026/08/14/X.HEIC`）。不剥的话两边目录永远不相等，整库都会被判成
 * 「目录漂移」——这是这个功能最容易写错的一处，单测里专门有一条覆盖。
 */
function compareParts(relPath: string): { dir: string; base: string; kind: FileKind; key: string } {
  const stripped = cloudRelativePath(relPath)
  const slash = stripped.lastIndexOf('/')
  const dir = slash >= 0 ? stripped.slice(0, slash) : ''
  const filename = stripped.slice(slash + 1)
  const base = baseName(filename)
  const kind = kindOf(filename)
  return { dir, base, kind, key: `${dir}|${base}|${kind}` }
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
 * 给「精确同名认领后剩下的本地多余副本」生成备注。
 *
 * 只有当额外副本是 JPEG、带 icloudpd 去重后缀、与已认领原文件字节数完全相同，
 * 且后缀数字不等于它自身大小时，才归因给 iCloudPD 的 EXIF 补写判断缺陷：
 * 这正是「后缀是改名前云端大小、补写 EXIF 后本地文件变小」留下的指纹。
 * 其余本地多余副本只记普通备注，不甩锅给上游。
 */
function duplicateInfoFor(extra: FileRef, claim: ExactNameClaim): LocalDuplicateInfo {
  const extraFilename = filenameOf(extra.relPath)
  const suffix = sizeSuffixOf(extraFilename)
  const isIcloudpdExifDuplicate =
    extra.kind === 'photo' &&
    /\.jpe?g$/i.test(extraFilename) &&
    sizeSuffixOf(claim.matchedFilename) === null &&
    suffix !== null &&
    extra.size !== null &&
    claim.canonicalSize !== null &&
    extra.size === claim.canonicalSize &&
    suffix !== extra.size

  if (isIcloudpdExifDuplicate) {
    return {
      matchedFilename: claim.matchedFilename,
      cause: 'icloudpd-exif-duplicate',
      summary: `疑似 iCloudPD 判断缺陷造成的重复下载：云端仅有原文件「${claim.matchedFilename}」`,
      note:
        `云端只有同名原文件「${claim.matchedFilename}」。这份带 -${suffix} 后缀的副本与它大小完全相同，` +
        '疑似 iCloudPD 补写 JPEG EXIF 后文件大小变化、被误判为另一张照片而重复下载。可清理本地副本，不影响云端。',
    }
  }
  return {
    matchedFilename: claim.matchedFilename,
    cause: 'local-extra',
    summary: `本地同键多余副本：云端仅有原文件「${claim.matchedFilename}」`,
    note: `云端只有同名原文件「${claim.matchedFilename}」，这份是同键的本地多余副本，可清理，不影响云端。`,
  }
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
  for (const entry of cloudEntries) {
    const { key } = compareParts(entry.relPath)
    const byKey = cloudByKey.get(key) ?? []
    byKey.push(entry)
    cloudByKey.set(key, byKey)
  }

  // ---------- 索引本地 ----------
  const localFiles: FileRef[] = []
  for (const asset of localAssets) {
    localFiles.push(toFileRef(asset.path, 'main', asset.size))
    if (asset.liveVideo) localFiles.push(toFileRef(asset.liveVideo, 'live', asset.liveVideoSize ?? null))
  }
  const localByKey = new Map<string, FileRef[]>()
  for (const f of localFiles) {
    const list = localByKey.get(f.key) ?? []
    list.push(f)
    localByKey.set(f.key, list)
  }

  /**
   * 精确同名认领表：仅当云端同键恰好 1 份、本地同键多份，且本地恰好只有一份
   * 与云端路径精确同名（大小写不敏感，Windows 口径）时成立。
   *
   * 精确命中 0 份或多份都不认领——保持原来的保守判定，不猜。
   */
  const exactClaims = new Map<string, ExactNameClaim>()
  for (const [key, cloudRefs] of cloudByKey) {
    if (cloudRefs.length !== 1) continue
    const localRefs = localByKey.get(key) ?? []
    if (localRefs.length <= 1) continue
    const cloudExact = cloudRelativePath(cloudRefs[0].relPath)
    const hits = localRefs.filter((r) => cloudRelativePath(r.relPath) === cloudExact)
    if (hits.length !== 1) continue
    exactClaims.set(key, {
      canonicalPath: hits[0].relPath,
      canonicalSize: hits[0].size,
      matchedFilename: filenameOf(cloudRefs[0].relPath),
      cloudEntry: cloudRefs[0],
    })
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
  /** 已按大小配对计数过的键，避免同一键被多次 verdict 重复累计 */
  const sizePairedKeys = new Set<string>()
  /** 精确同名认领的云端条目已占用过的键，避免重复占用 */
  const claimedCloudKeys = new Set<string>()
  let sizePaired = 0

  const verdictOf = (ref: FileRef): FileVerdict => {
    const sameKey = cloudByKey.get(ref.key) ?? []
    const localRefs = localByKey.get(ref.key) ?? []
    const localSameKey = localRefs.length

    // ④' 云端 1 份 + 本地多份，且恰好一份精确同名 → 认领它；其余本地同键文件是多余副本
    const claim = exactClaims.get(ref.key)
    if (claim) {
      if (ref.relPath === claim.canonicalPath) {
        if (!claimedCloudKeys.has(ref.key)) {
          markUsed(claim.cloudEntry.relPath)
          claimedCloudKeys.add(ref.key)
        }
        return { kind: 'matched' }
      }
      return { kind: 'extra', claim }
    }

    // ① 同目录 + 同基名 + 同类型，两侧各一份
    if (sameKey.length === 1 && localSameKey === 1) {
      markUsed(sameKey[0].relPath)
      return { kind: 'matched' }
    }

    // ② 同目录同名多份，但两侧份数相等且本地能靠字节数逐份区分 → 视为一一对应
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

    // ③ 同一个目录里同名多份，双方份数对不上、或大小也分不开 → 真歧义
    if (sameKey.length > 1 || localSameKey > 1) {
      for (const e of sameKey) markUsed(e.relPath)
      return { kind: 'duplicate' }
    }

    // ④ 这个目录下云端没有这一份 → 云端已删（或从没上传过），本地独有。
    //    不去其他目录找同名文件：同名照片在库里到处都是，那跟「这一份在不在云端」
    //    毫无关系，只会把确定的结论降级成待确认。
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
      const mainOk = mainVerdict.kind === 'matched'
      review.push({
        id: asset.id,
        path: asset.path,
        filename: asset.filename,
        reason: 'live-pair-partial',
        note: mainOk
          ? `实况只匹配到一半：主图在云端存在，配对视频${
              liveVerdict.kind === 'missing' ? '已不在云端' : '同目录下有多份，对不上'
            }`
          : `实况只匹配到一半：配对视频在云端存在，主图${
              mainVerdict.kind === 'missing' ? '已不在云端' : '同目录下有多份，对不上'
            }`,
        cloudPath: null,
      })
      continue
    }

    // 同一个目录里同名多份、分不清哪一份对应哪一份 → 待确认
    if (
      mainVerdict.kind === 'duplicate' ||
      liveVerdict?.kind === 'duplicate' ||
      (mainVerdict.kind === 'extra' && liveVerdict?.kind === 'extra')
    ) {
      review.push({
        id: asset.id,
        path: asset.path,
        filename: asset.filename,
        reason: 'duplicate',
        note: '所在目录里有同名同类型的多份文件，无法确定哪一份被删除',
        cloudPath: null,
      })
      continue
    }

    // 这个目录下云端没有（主文件与配对视频都没有）：本地独有
    // 若它是精确同名认领后剩下的同键副本，带上备注说明它为什么出现在这里
    const extraVerdict =
      mainVerdict.kind === 'extra' ? mainVerdict : liveVerdict?.kind === 'extra' ? liveVerdict : null
    const duplicate = extraVerdict
      ? duplicateInfoFor(extraVerdict === mainVerdict ? mainRef : liveRef!, extraVerdict.claim)
      : undefined
    localOnly.push({
      id: asset.id,
      path: asset.path,
      filename: asset.filename,
      type: asset.type,
      dateTaken: asset.dateTaken,
      size: asset.size,
      mtime: asset.mtime,
      liveVideo: asset.liveVideo,
      ...(duplicate ? { duplicate } : {}),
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
    /**
     * 展示用的原始路径：`normalized` 是小写化的**匹配键**，不能拿去显示。
     * 用户看到的必须是云端/磁盘上真实的大小写（`IMG_0108.HEIC`），否则
     * 会以为这个应用把文件名改了，而且和本地那份同一个文件看起来像两个。
     */
    const displayPath = entry.relPath.replace(/\\/g, '/').replace(/^\/+/, '')
    const filename = displayPath.slice(displayPath.lastIndexOf('/') + 1)
    const dir = normalizeDir(normalized)
    cloudOnly.push({
      path: normalized,
      displayPath,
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
