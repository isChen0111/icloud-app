/**
 * 扫描第 ③④ 段：提取元数据 + 入库（阶段 3-8 从 `doRunScan` 拆出）
 *
 * 这一段是整轮扫描里唯一写库的地方，两条写路径必须分开看：
 *   - **复用路径**：签名（size+mtime）与库里一致 → 元数据原样取自 `existingMeta`，
 *     只把「有修正语义」的列（type / live_video / 两侧 UUID / source）写回去。
 *     稳态下九成资产走这里，于是干脆连写库都跳过（skipWrite，见下）。
 *   - **重新提取路径**：新文件或签名变了 → 从探测缓存取元数据；取不到再读一次文件兜底。
 *
 * 事务批量提交（每 200 行）不变：单行 UPSERT + FTS 重写各一次，逐行提交会把
 * 万级首扫从几分钟拖到十几分钟。
 */
import fs from 'node:fs'
import type Database from 'better-sqlite3'
import { readImageMeta, readVideoMeta } from '../metadata/index.js'
import {
  mergeDateResolution,
  resolutionToColumns,
  resolveMediaDate,
  type DateResolution,
} from '../metadata/dateResolver.js'
import { thumbCachePath } from '../pipeline/thumbnails.js'
import { toDateCompact } from '../utils/date.js'
import { sourceOfRelPath } from '../utils/path.js'
import { createLogger } from '../core/logger.js'
import type { PairGroup } from '../media/livePair.js'
import { scanProgress } from './state.js'
import { manifestKey } from './manifest.js'
import { cidOfFile, type ExistingMeta, type ProbeCache, type RawFile } from './types.js'

const log = createLogger('scanner')

/** 每批提交的行数：太小事务开销高，太大单次持锁时间长（前端轮询会被拖住） */
const BATCH_SIZE = 200

/** 从库里读出现有资产的元数据快照（增量续跑与「配对是否修正」判断都靠它） */
export function loadExistingMeta(db: Database.Database): Map<string, ExistingMeta> {
  const existingMeta = new Map<string, ExistingMeta>()
  const rows = db
    .prepare(
      `SELECT file_path, width, height, duration, orientation, gps_lat, gps_lon, type, live_video, content_identifier, live_video_cid, file_size, file_mtime, meta_source, source,
        taken_at_utc, taken_at_local, tz_offset_minutes, tz_source, date_source, date_confidence, date_precision, date_raw FROM assets`,
    )
    .all() as {
    file_path: string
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
    taken_at_utc: string
    taken_at_local: string
    tz_offset_minutes: number
    tz_source: string
    date_source: string
    date_confidence: string
    date_precision: string
    date_raw: string | null
  }[]
  for (const r of rows) {
    existingMeta.set(r.file_path, {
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
      takenAtUtc: r.taken_at_utc,
      takenAtLocal: r.taken_at_local,
      tzOffsetMinutes: r.tz_offset_minutes,
      tzSource: r.tz_source,
      dateSource: r.date_source,
      dateConfidence: r.date_confidence,
      datePrecision: r.date_precision,
      dateRaw: r.date_raw,
    })
  }
  return existingMeta
}

/**
 * 从现有资产行构建「实况伴生视频 → 已记录 UUID」提示表。
 * 键统一成清单路径（正斜杠），由扫描入口按清单差异过滤出未变化的伴生视频后再传给 probeAll。
 */
export function loadLiveVideoCidHints(db: Database.Database): Map<string, string | null> {
  const rows = db
    .prepare(`SELECT live_video, live_video_cid FROM assets WHERE live_video IS NOT NULL`)
    .all() as { live_video: string; live_video_cid: string | null }[]
  const out = new Map<string, string | null>()
  for (const r of rows) out.set(manifestKey(r.live_video), r.live_video_cid)
  return out
}

export interface IngestArgs {
  db: Database.Database
  /** 配对后的资产（主资产 + 可选的实况视频） */
  assets: PairGroup<RawFile>[]
  existingMeta: Map<string, ExistingMeta>
  /** ②′ 探测段的产出 */
  probe: ProbeCache
  /** 本轮扫描所属库的缓存目录快照（签名变化的旧缩略图按它删） */
  cacheDir: string
  /** 强制重探：即使签名未变也用本轮探测结果重建该行（修复异常元数据） */
  forceReprobe?: boolean
  /** 增量登记：不改写 scanProgress（进度只归完整扫描） */
  silent?: boolean
}

export interface IngestResult {
  /** 签名变化 → 缩略图缓存已失效的资产 id（供日志与后续统计） */
  changedIds: number[]
  /** R-04：签名变了但元数据重新提取不到任何值（文件损坏/写入中）而回退旧值的数量 */
  metaFallbackCount: number
  /** 本轮因不可读且无目录日期兜底而跳过的资产数（>0 时不得把清单标记为完整） */
  skippedUnreadable: number
  /** 本轮实际写入资产表的行数（新增/签名变化/配对或来源修正；稳态跳过写库时为 0） */
  writtenCount: number
  /** 本轮实际写库覆盖到的文件路径（主文件 + 实况伴生视频，相对库根），供增量登记更新清单 */
  writtenPaths: string[]
}

/** 一行待写入的 17 个位置参数（顺序与下方 INSERT 列表严格对应） */
type Row = unknown[]
/** 行内各列的下标（命名出来，避免 `r[3]` 这种看不懂的字面量散落） */
const COL_TAKEN_AT_LOCAL = 17

/**
 * 清掉「签名变化」资产的旧缩略图缓存（grid + detail）。
 *
 * 状态在事务里已置 pending；缓存不删则 ensureThumbnail 命中旧文件直接返回、
 * 永远不重新生成。deleteAssetById 会删缓存，但这里只删缓存、保留资产行。
 */
function invalidateChangedThumbs(changedIds: number[], cacheDir: string): void {
  if (changedIds.length === 0) return
  for (const id of changedIds) {
    for (const size of ['grid', 'detail'] as const) {
      // P2-2：单个缓存文件被占用（EPERM）不应中断整轮扫描——失败跳过，下次扫描/对账再清理
      try {
        fs.rmSync(thumbCachePath(size, id, cacheDir), { force: true })
      } catch (err) {
        log.warn(`[scan] 删除签名变化的缩略图缓存失败（跳过）: ${id}/${size}`, (err as Error).message)
      }
    }
  }
  log.info(`[scan] 源文件签名变化：${changedIds.length} 个资产的缩略图缓存已失效并重新入队`)
}

interface BuiltRow {
  row: Row
  /** 元数据全部落空、回退到库中原值 */
  fellBack: boolean
}

/** 从库中原值还原 DateResolution（稳定性合并用） */
function existingResolution(exist: ExistingMeta | undefined): DateResolution | null {
  if (!exist || !exist.takenAtUtc || !exist.takenAtLocal) return null
  return {
    takenAtUtc: exist.takenAtUtc,
    takenAtLocal: exist.takenAtLocal,
    tzOffsetMinutes: exist.tzOffsetMinutes,
    tzSource: exist.tzSource as DateResolution['tzSource'],
    dateSource: exist.dateSource as DateResolution['dateSource'],
    dateConfidence: exist.dateConfidence as DateResolution['dateConfidence'],
    datePrecision: exist.datePrecision as DateResolution['datePrecision'],
    dateRaw: exist.dateRaw,
    canPatchExif: false,
  }
}

/**
 * 重新提取路径：为新文件 / 签名变化的文件拼一行待写入数据。
 *
 * 日期统一走 metadata/dateResolver（元数据 → 可信目录+mtime → mtime 兜底），
 * 并按文件变更稳定性规则合并旧值（mtime-only / 元数据剥离不覆盖高置信度旧日期）。
 *
 * 返回 `null` 表示「本资产本轮跳过」（文件瞬时不可读且没有目录日期兜底），
 * 调用方据此只推进进度、不写库。
 */
async function buildRow(
  a: PairGroup<RawFile>,
  exist: ExistingMeta | undefined,
  probe: ProbeCache,
  isVideo: boolean,
  type: string,
  forceReprobe: boolean,
): Promise<BuiltRow | null> {
  const absPath = a.image.absPath
  let width: number | null = null
  let height: number | null = null
  let duration: number | null = null
  let orientation: number | null = null
  let gpsLat: number | null = null
  let gpsLon: number | null = null
  let imageMeta = null as Awaited<ReturnType<typeof readImageMeta>> | null
  let videoMeta = null as Awaited<ReturnType<typeof readVideoMeta>> | null

  if (isVideo) {
    // ②′ 已探测过这个视频（新增/签名变化的都在那轮读过），直接复用；
    // 缓存未命中是兜底（理论上不会发生，留作防御）。
    const vm = probe.videoMeta.get(a.image.relPath) ?? (await readVideoMeta(absPath))
    videoMeta = vm
    duration = vm.duration
    width = vm.width
    height = vm.height
    // 探测阶段 ffprobe 没拿到 UUID 时这里还有一次机会：ffprobe 的输出本来就带
    // com.apple.quicktime.content.identifier，白拿。
    if (!cidOfFile(probe, a.image) && vm.contentIdentifier) {
      probe.cidOf.set(a.image.relPath, vm.contentIdentifier)
    }
  } else {
    // ②′ 探测阶段已经解析过这个文件（新增/签名变化的图片都在那轮读过），直接复用；
    // 缓存未命中才是真的一次额外解析（理论上不会发生，留作兜底）
    const im = probe.imageMeta.get(a.image.relPath) ?? (await readImageMeta(absPath))
    imageMeta = im
    orientation = im.orientation
    gpsLat = im.gps?.lat ?? null
    gpsLon = im.gps?.lon ?? null
    width = im.width
    height = im.height
    // EXIF 拿不到尺寸时用 sharp 兜底（见 pipeline/thumbnails.ts 的 ensureSize）
  }

  const pairedVideoMeta = a.liveVideo ? (probe.videoMeta.get(a.liveVideo.relPath) ?? null) : null
  let freshDate = resolveMediaDate({
    kind: isVideo ? 'video' : 'image',
    imageMeta,
    videoMeta,
    pairedVideoMeta,
    relPath: a.image.relPath,
    mtimeMs: a.image.mtimeMs,
  })

  // R-04：签名变化的文件重新提取。若提取结果「全空」（文件损坏、只写了一半、
  // 或该格式本来就没有 EXIF），不能把库里已有的一整套值抹成 null —— 回退旧值并计数。
  let fellBack = false
  const freshMetaUsable = isVideo
    ? duration != null ||
      width != null ||
      videoMeta?.creationTime != null ||
      videoMeta?.appleCreationDate != null
    : imageMeta?.dateTaken != null || width != null || height != null || orientation != null || gpsLat != null
  if (exist && !freshMetaUsable) {
    width = exist.width
    height = exist.height
    duration = exist.duration
    orientation = exist.orientation
    gpsLat = exist.gpsLat
    gpsLon = exist.gpsLon
    fellBack = true
  }

  const oldDate = existingResolution(exist)
  let dateRes = freshDate
  if (dateRes && oldDate) {
    const sizeChanged = exist ? exist.size !== null && exist.size !== a.image.size : true
    dateRes = mergeDateResolution(oldDate, dateRes, { sizeChanged, forceReprobe })
  } else if (!dateRes && oldDate) {
    dateRes = oldDate
  }
  if (!dateRes) {
    log.warn(`[scan] 跳过不可读/无日期的文件: ${a.image.relPath}`)
    return null
  }
  const dc = resolutionToColumns(dateRes)

  return {
    fellBack,
    row: [
      a.image.relPath,
      type,
      a.image.fileName,
      width,
      height,
      duration,
      orientation,
      gpsLat,
      gpsLon,
      a.liveVideo ? a.liveVideo.relPath : null,
      a.image.size,
      a.image.mtimeMs,
      cidOfFile(probe, a.image),
      a.liveVideo ? cidOfFile(probe, a.liveVideo) : null,
      isVideo ? (probe.metaSource.get(a.image.relPath) ?? 'ffprobe') : null,
      sourceOfRelPath(a.image.relPath),
      dc.taken_at_utc,
      dc.taken_at_local,
      dc.tz_offset_minutes,
      dc.tz_source,
      dc.date_source,
      dc.date_confidence,
      dc.date_precision,
      dc.date_raw,
    ],
  }
}

/** 逐资产入库：签名未变 → 至多写修正列（稳态直接跳过）；变化/新增 → 重新提取后写全行 */
export async function ingestAssets({
  db,
  assets,
  existingMeta,
  probe,
  cacheDir,
  forceReprobe = false,
  silent = false,
}: IngestArgs): Promise<IngestResult> {
  // RETURNING id：UPSERT 后直接拿到主键，同步 FTS 索引（见下方 upsertFts）
  // F-03 修复：DO UPDATE 同时写入 file_size/file_mtime（签名列）。
  const insert = db.prepare(`
    INSERT INTO assets (file_path, type, filename, width, height, duration, orientation, gps_lat, gps_lon, live_video, file_size, file_mtime, content_identifier, live_video_cid, meta_source, source,
      taken_at_utc, taken_at_local, tz_offset_minutes, tz_source, date_source, date_confidence, date_precision, date_raw)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(file_path) DO UPDATE SET
      type=excluded.type, filename=excluded.filename,
      width=excluded.width, height=excluded.height, duration=excluded.duration,
      orientation=excluded.orientation, gps_lat=excluded.gps_lat, gps_lon=excluded.gps_lon,
      live_video=excluded.live_video,
      file_size=excluded.file_size, file_mtime=excluded.file_mtime,
      content_identifier=excluded.content_identifier, live_video_cid=excluded.live_video_cid,
      meta_source=excluded.meta_source, source=excluded.source,
      taken_at_utc=excluded.taken_at_utc, taken_at_local=excluded.taken_at_local,
      tz_offset_minutes=excluded.tz_offset_minutes, tz_source=excluded.tz_source,
      date_source=excluded.date_source, date_confidence=excluded.date_confidence,
      date_precision=excluded.date_precision, date_raw=excluded.date_raw
    RETURNING id
  `)

  // FTS 同步：search_text 存小写文件名（搜索不区分大小写），date_local 支持搜日期，
  // date_compact 为去标点日期（搜 "202409" 这类紧凑写法）。
  // INSERT OR REPLACE：按 rowid（=assets.id）覆盖旧行，增量重扫时索引保持一致。
  const upsertFts = db.prepare(
    `INSERT OR REPLACE INTO assets_fts(rowid, search_text, date_local, date_compact)
     VALUES (?, lower(?), ?, ?)`,
  )

  // F-03 修复：源文件签名变化 → 缩略图状态重置 SQL（文件变了 = 新内容，清旧 error/ignored）
  const resetThumb = db.prepare(
    `UPDATE assets SET thumb_status='pending', thumb_error=NULL, thumb_ignored=0 WHERE id=?`,
  )
  // 复用分支里签名变化的 relPath（按 r[0] 匹配拿 id，事务内统一重置）
  const changedRelPaths = new Set<string>()
  const changedIds: number[] = []
  let metaFallbackCount = 0
  let skippedUnreadable = 0
  let writtenCount = 0
  const writtenPathSet = new Set<string>()

  const scanAll = db.transaction((rows: unknown[][]) => {
    for (const r of rows) {
      const { id } = insert.get(...r) as { id: number } // 数组展开为 24 个位置参数（注意：值不能是数组，better-sqlite3 会把数组值再展开）
      const dateLocal = r[COL_TAKEN_AT_LOCAL] as string
      upsertFts.run(id, r[2] as string, dateLocal, toDateCompact(dateLocal)) // filename → search_text（lower 由 SQL 处理），本地日期 + 紧凑日期（R-26：与启动回填共用同一实现）
      writtenPathSet.add(r[0] as string)
      if (typeof r[9] === 'string' && r[9]) writtenPathSet.add(r[9])
      // F-03 修复：同路径源文件签名变化 → 状态置 pending（旧缩略图缓存随后统一删除）
      if (changedRelPaths.has(r[0] as string)) {
        resetThumb.run(id)
        changedIds.push(id)
      }
    }
    writtenCount += rows.length
  })

  const batch: unknown[][] = []
  for (const a of assets) {
    const fileCount = 1 + Number(a.liveVideo !== null)
    const isVideo = a.image.kind === 'video'
    let type: 'photo' | 'video' | 'live' = a.image.kind === 'image' ? 'photo' : 'video'
    if (a.liveVideo) type = 'live'

    // —— 配对修正（本次修复重点）——
    // 已入库的文件：文件内容未变则复用现有元数据（iCloudPD 只读快照），
    // 但仍执行 UPSERT，让 type / live_video 按新的配对结果修正，
    // 同时把之前因跨目录同名而漏掉的视频（现在是独立 video 或新 live）补进来。
    const exist = existingMeta.get(a.image.relPath)
    // F-03 + R-04：签名（size + mtime）与上次不同 = 同一路径已被换成别的文件：
    //   - 缩略图缓存必须失效（changedRelPaths → 事务内置 pending，末尾删缓存）
    //   - 元数据也不能再复用。旧实现只做了前者，覆盖同一路径的照片/视频后
    //     日期 / 宽高 / 时长永远是旧值 → 排序位置错、网格宽高比错、详情信息错。
    const changed =
      exist != null &&
      exist.size !== null &&
      (exist.size !== a.image.size || exist.mtimeMs !== a.image.mtimeMs)
    const liveVideoRel = a.liveVideo ? a.liveVideo.relPath : null
    // 来源由路径派生（库内只有 icloud/ 与 import/ 两棵子树），每轮重算成本可忽略
    const source = sourceOfRelPath(a.image.relPath)

    if (exist && !changed && !forceReprobe) {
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
        (exist.contentIdentifier ?? null) === cidOfFile(probe, a.image) &&
        (exist.liveVideoCid ?? null) === (a.liveVideo ? cidOfFile(probe, a.liveVideo) : null) &&
        // 来源列为 NULL 的历史行也要走一次写库（与 file_size 同理）：它是筛选的索引列，
        // 留着 NULL 会让这行在「只看 iCloud」下消失。
        exist.source === source
      if (!skipWrite) {
        batch.push([
          a.image.relPath,
          type,
          a.image.fileName,
          exist.width,
          exist.height,
          exist.duration,
          exist.orientation,
          exist.gpsLat,
          exist.gpsLon,
          liveVideoRel,
          a.image.size,
          a.image.mtimeMs,
          cidOfFile(probe, a.image),
          a.liveVideo ? cidOfFile(probe, a.liveVideo) : null,
          exist.metaSource,
          source,
          exist.takenAtUtc,
          exist.takenAtLocal,
          exist.tzOffsetMinutes,
          exist.tzSource,
          exist.dateSource,
          exist.dateConfidence,
          exist.datePrecision,
          exist.dateRaw,
        ])
        if (batch.length >= BATCH_SIZE) scanAll(batch.splice(0))
      }
      if (!silent) {
        scanProgress.scannedFiles = Math.min(scanProgress.totalFiles, scanProgress.scannedFiles + fileCount)
        scanProgress.assetsFound++
      }
      continue
    }
    if (changed) changedRelPaths.add(a.image.relPath)

    const built = await buildRow(a, exist, probe, isVideo, type, forceReprobe)
    if (!built) {
      // 不可读且无目录兜底：本轮跳过本资产（进度照进，否则总数永远差一截）
      skippedUnreadable++
      if (!silent) {
        scanProgress.scannedFiles = Math.min(scanProgress.totalFiles, scanProgress.scannedFiles + fileCount)
      }
      continue
    }
    if (built.fellBack) metaFallbackCount++

    batch.push(built.row)
    if (!silent) {
      scanProgress.scannedFiles = Math.min(scanProgress.totalFiles, scanProgress.scannedFiles + fileCount)
      scanProgress.assetsFound++
      // 只有走到这里才是真正的「新增一行」。不能在最前面用 !exist 计数：
      // 上面的时间兜底链里还有一条 stat 失败 → 跳过，那里并没有写库。
      if (!exist) scanProgress.assetsAdded++
    }

    // 每 200 条批量提交一次（事务提升性能）
    if (batch.length >= BATCH_SIZE) scanAll(batch.splice(0))
  }
  if (batch.length > 0) scanAll(batch)

  invalidateChangedThumbs(changedIds, cacheDir)
  if (metaFallbackCount > 0) {
    // 只汇总一行：损坏目录/半写文件可能成批出现，逐条打会刷屏
    log.warn(`[scan] ${metaFallbackCount} 个签名变化的文件元数据提取为空，已保留库中原值`)
  }

  return { changedIds, metaFallbackCount, skippedUnreadable, writtenCount, writtenPaths: [...writtenPathSet] }
}
