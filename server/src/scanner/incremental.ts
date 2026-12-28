/**
 * 增量登记（ADR-0014；2026-12-25 改为事件驱动 + 实况配对感知）
 *
 * 输入是「刚刚落位/写完稳定的少量文件路径」，只走一遍：
 *   路径规范化 → 与库内已有资产联合配对 → 探测 → 入库 → 清理被合并的旧独立视频行
 *   → 更新清单 → 推进 dataVersion → 唤醒缩略图队列。
 *
 * 实况配对感知（解决主图与视频分批到达）：
 *   增量登记不只看本批内部配对，还会按同一套规则（UUID 全局优先、同目录基名兜底）
 *   从库里找已存在的另一半：
 *     - 先到 HEIC、后到 MOV → 在原照片行上补 live_video（保留 id 与缩略图，不新增行）；
 *     - 先到 MOV、后到 HEIC → 新照片行配成 live，并删掉先前的独立视频行与旧缩略图/标记；
 *     - 同一批到齐 → 与完整扫描一样直接一条 live 行。
 *   收尾完整扫描因此只需兜底校验，不再需要处理「拆分入库后再合并」的遗留数据。
 *
 * 不替代完整扫描：删除对账、空目录清理、孤儿缩略图清理由收尾/周期完整扫描负责；
 * 导入通过 fsImport 的 onAssetSettled 按资产组传路径，同步通过 watcher 落位采集模式收集路径。
 *
 * 串行化：由 scanner/index.ts 的 runIncrementalRegister 挂到同库扫描链上，
 * 同一库内不会与完整扫描并发写库；不同库互不阻塞。
 */
import fs from 'node:fs'
import path from 'node:path'
import type Database from 'better-sqlite3'
import { getDb } from '../db/index.js'
import { bumpDataVersion } from '../db/dataVersion.js'
import { mediaKindOf } from '../core/mediaTypes.js'
import { wakeThumbnailQueue } from '../pipeline/queue.js'
import { ingestAssets, loadExistingMeta } from './ingest.js'
import { manifestKey, markManifestIncomplete, upsertMediaManifest } from './manifest.js'
import { livePairingKey, pairLiveAssets, type PairFile, type PairGroup } from '../media/livePair.js'
import { probeAll } from './probe.js'
import { deleteAssetById } from './reconcile.js'
import type { LibraryPaths } from '../core/libraryRuntime.js'
import type { ExistingMeta, ProbeCache, RawFile } from './types.js'

export interface IncrementalRegisterOptions {
  /** 登记写入后是否唤醒缩略图队列（默认 true，测试隔离可关） */
  enqueueThumbnails?: boolean
}

export interface IncrementalRegisterResult {
  /** 本次传入并解析到的落位文件数（不含库内已有的实况另一半） */
  checked: number
  /** 实际写入资产表的行数（被合并删除的旧独立视频行不计入） */
  written: number
}

/** 把传入路径规范化成库内相对路径与绝对路径；越界、非媒体、已不存在的一律忽略 */
async function resolveRawFiles(lib: LibraryPaths, inputPaths: readonly string[]): Promise<RawFile[]> {
  const root = path.resolve(lib.root)
  const seen = new Set<string>()
  const files: RawFile[] = []
  for (const input of inputPaths) {
    const absPath = path.isAbsolute(input) ? path.resolve(input) : path.resolve(root, input)
    const relPath = path.relative(root, absPath)
    if (!relPath || relPath.startsWith('..') || path.isAbsolute(relPath)) continue
    const key = manifestKey(relPath)
    if (seen.has(key)) continue
    const kind = mediaKindOf(absPath)
    if (kind === null) continue
    try {
      const st = await fs.promises.stat(absPath)
      if (!st.isFile()) continue
      seen.add(key)
      files.push({
        absPath,
        relPath,
        fileName: path.basename(absPath),
        kind,
        size: st.size,
        mtimeMs: Math.trunc(st.mtimeMs),
      })
    } catch {
      // 文件在落位后被移走/不可读：留给收尾完整扫描对账
    }
  }
  return files
}

interface AssetRowRef {
  id: number
  filePath: string
  liveVideo: string | null
}

/** 参与「本批文件 × 库内已有资产」联合配对的一条候选记录 */
export interface ExistingPairEntry {
  relPath: string
  fileName: string
  kind: 'image' | 'video'
  cid: string | null
  meta: ExistingMeta | null
  role: 'main' | 'companion'
  /** 所属资产行主文件路径（用于把主图与伴生视频成对拉进候选） */
  ownerPath: string
  /** 所属资产行 id（清理旧独立视频行时用） */
  rowId: number
}

interface ExistingPairIndex {
  mainByOwner: Map<string, ExistingPairEntry>
  companionByOwner: Map<string, ExistingPairEntry>
  /** 库中当前以「独立视频资产」存在的行（file_path 为视频路径） */
  standaloneVideoRows: Map<string, ExistingPairEntry>
  byExactPath: Map<string, ExistingPairEntry[]>
  byPairKey: Map<string, ExistingPairEntry[]>
  byCid: Map<string, ExistingPairEntry[]>
}

function pushIndex<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const arr = map.get(key)
  if (arr) arr.push(value)
  else map.set(key, [value])
}

/** 用库内现有资产行构建配对索引（路径统一按正斜杠做键） */
function buildExistingPairIndex(
  db: Database.Database,
  existingMeta: Map<string, ExistingMeta>,
): ExistingPairIndex {
  const rows = db
    .prepare(`SELECT id, file_path AS filePath, live_video AS liveVideo FROM assets`)
    .all() as AssetRowRef[]
  const index: ExistingPairIndex = {
    mainByOwner: new Map(),
    companionByOwner: new Map(),
    standaloneVideoRows: new Map(),
    byExactPath: new Map(),
    byPairKey: new Map(),
    byCid: new Map(),
  }

  const addIndex = (entry: ExistingPairEntry): void => {
    const key = manifestKey(entry.relPath)
    pushIndex(index.byExactPath, key, entry)
    pushIndex(index.byPairKey, livePairingKey(entry), entry)
    if (entry.cid) pushIndex(index.byCid, entry.cid, entry)
  }

  for (const row of rows) {
    const meta = existingMeta.get(row.filePath)
    if (!meta) continue
    const kind = mediaKindOf(row.filePath) ?? (meta.type === 'video' ? 'video' : 'image')
    const main: ExistingPairEntry = {
      relPath: row.filePath,
      fileName: path.basename(row.filePath),
      kind,
      cid: meta.contentIdentifier,
      meta,
      role: 'main',
      ownerPath: row.filePath,
      rowId: row.id,
    }
    const ownerKey = manifestKey(row.filePath)
    index.mainByOwner.set(ownerKey, main)
    if (kind === 'video') index.standaloneVideoRows.set(ownerKey, main)
    addIndex(main)

    if (row.liveVideo) {
      const companion: ExistingPairEntry = {
        relPath: row.liveVideo,
        fileName: path.basename(row.liveVideo),
        kind: 'video',
        cid: meta.liveVideoCid,
        meta: null,
        role: 'companion',
        ownerPath: row.filePath,
        rowId: row.id,
      }
      index.companionByOwner.set(ownerKey, companion)
      addIndex(companion)
    }
  }
  return index
}

function syntheticRawFile(lib: LibraryPaths, entry: ExistingPairEntry): RawFile {
  return {
    relPath: entry.relPath,
    absPath: path.resolve(lib.root, entry.relPath),
    fileName: entry.fileName,
    kind: entry.kind,
    size: entry.meta?.size ?? 0,
    mtimeMs: entry.meta?.mtimeMs ?? 0,
  }
}

export interface IncrementalPairingResult {
  /** 只包含本批文件的资产组（库内未涉及本批的资产不会进入入库段） */
  assets: PairGroup<RawFile>[]
  /** 因被合并为实况伴生视频而需要删除的旧独立视频行 */
  supersededVideos: ExistingPairEntry[]
  /** 删除旧行时连带删掉的清单行需要补回的签名（旧独立视频主文件） */
  manifestRepairFiles: RawFile[]
  /** 旧行缺少签名、无法精确补回清单时置位，交给收尾完整扫描重建 */
  manifestIncomplete: boolean
}

/**
 * 把本批新文件与库内已存在的实况另一半放在一起重新配对。
 *
 * 只把「与本批文件按同一路径 / 同目录配对基名 / 同 UUID 可能相关」的既有资产行
 * 拉进候选，并按整行（主图 + 伴生视频）一起参与配对，避免拆散已有实况。
 */
export function pairIncrementalAssets(
  db: Database.Database,
  lib: LibraryPaths,
  rawFiles: RawFile[],
  existingMeta: Map<string, ExistingMeta>,
  probe: ProbeCache,
): IncrementalPairingResult {
  const index = buildExistingPairIndex(db, existingMeta)
  const incomingKeys = new Set(rawFiles.map((f) => manifestKey(f.relPath)))
  const cidOf = (f: PairFile): string | null => probe.cidOf.get(f.relPath) ?? null
  const ownerKeys = new Set<string>()

  for (const f of rawFiles) {
    const key = manifestKey(f.relPath)
    const cid = cidOf(f)
    for (const list of [
      index.byExactPath.get(key),
      index.byPairKey.get(livePairingKey(f)),
      cid ? index.byCid.get(cid) : undefined,
    ]) {
      if (!list) continue
      for (const entry of list) ownerKeys.add(manifestKey(entry.ownerPath))
    }
  }

  const selected = new Map<string, ExistingPairEntry>()
  const addSelected = (entry: ExistingPairEntry | undefined): void => {
    if (!entry) return
    const key = manifestKey(entry.relPath)
    // 同一路径本批已有新签名/新探测结果，不能用库里的旧副本覆盖
    if (incomingKeys.has(key)) return
    if (!selected.has(key)) selected.set(key, entry)
  }

  for (const ownerKey of ownerKeys) {
    addSelected(index.mainByOwner.get(ownerKey))
    addSelected(index.companionByOwner.get(ownerKey))
  }

  // 把既有候选的 UUID 注入探测缓存：ingest 的复用分支与 skipWrite 判断都读 cidOfFile(probe, f)
  for (const entry of selected.values()) {
    probe.cidOf.set(entry.relPath, entry.cid)
  }

  const candidates: RawFile[] = [
    ...rawFiles,
    ...[...selected.values()].map((entry) => syntheticRawFile(lib, entry)),
  ]
  const { assets: allGroups } = pairLiveAssets(candidates, cidOf)
  const assets = allGroups.filter(
    (group) =>
      incomingKeys.has(manifestKey(group.image.relPath)) ||
      (group.liveVideo !== null && incomingKeys.has(manifestKey(group.liveVideo.relPath))),
  )

  // 若某一组的 liveVideo 路径此前是独立视频行，现在被合并进实况了：记下待删除的旧行
  const superseded = new Map<number, ExistingPairEntry>()
  for (const group of assets) {
    if (!group.liveVideo) continue
    const oldVideo = index.standaloneVideoRows.get(manifestKey(group.liveVideo.relPath))
    if (oldVideo && manifestKey(oldVideo.ownerPath) !== manifestKey(group.image.relPath)) {
      superseded.set(oldVideo.rowId, oldVideo)
    }
  }

  const manifestRepairFiles: RawFile[] = []
  let manifestIncomplete = false
  for (const row of superseded.values()) {
    if (row.meta?.size != null && row.meta?.mtimeMs != null) {
      manifestRepairFiles.push(syntheticRawFile(lib, row))
    } else {
      manifestIncomplete = true
    }
  }

  return { assets, supersededVideos: [...superseded.values()], manifestRepairFiles, manifestIncomplete }
}

/**
 * 执行一次增量登记（必须在目标库作用域内调用，并由扫描链串行化）。
 *
 * @param source 触发来源（仅用于调用侧诊断口径；登记逻辑不区分来源）
 * @param relPaths 刚写完稳定的文件绝对或相对路径
 */
export async function registerIncrementalLibrary(
  lib: LibraryPaths,
  source: 'import' | 'sync',
  relPaths: readonly string[],
  options: IncrementalRegisterOptions = {},
): Promise<IncrementalRegisterResult> {
  const rawFiles = await resolveRawFiles(lib, relPaths)
  if (rawFiles.length === 0) return { checked: 0, written: 0 }

  const db = getDb()
  const existingMeta = loadExistingMeta(db)
  // 借用 probeAll 的并发/快路径/熔断逻辑，只关掉 scanProgress 进度回写
  const probe = await probeAll(rawFiles, existingMeta, { silent: true })
  const { assets, supersededVideos, manifestRepairFiles, manifestIncomplete } = pairIncrementalAssets(
    db,
    lib,
    rawFiles,
    existingMeta,
    probe,
  )
  const result = await ingestAssets({
    db,
    assets,
    existingMeta,
    probe,
    cacheDir: lib.cacheDir,
    silent: true,
  })

  // 先完成 live 资产的写入，再删旧独立视频行：删除旧行会清掉它的缩略图/重复标记/清单行
  for (const row of supersededVideos) deleteAssetById(row.rowId, lib.cacheDir)

  // 清单补写：本次实际写入的新文件 + 被删除旧视频行里仍需作为 live_video 保留的伴生视频签名
  const writtenKeys = new Set(result.writtenPaths.map(manifestKey))
  const manifestFiles = new Map<string, RawFile>()
  for (const f of rawFiles) {
    if (writtenKeys.has(manifestKey(f.relPath))) manifestFiles.set(manifestKey(f.relPath), f)
  }
  for (const f of manifestRepairFiles) {
    if (!manifestFiles.has(manifestKey(f.relPath))) manifestFiles.set(manifestKey(f.relPath), f)
  }
  if (manifestFiles.size > 0) upsertMediaManifest(db, [...manifestFiles.values()])
  if (manifestIncomplete) markManifestIncomplete(db)

  const changed = result.writtenCount > 0 || supersededVideos.length > 0
  if (changed) {
    // 删除旧行时 deleteAssetById 已推进版本；写入新行时在这里推进
    if (result.writtenCount > 0) bumpDataVersion(db)
    if (options.enqueueThumbnails !== false) wakeThumbnailQueue(lib)
  }

  // source 仅保留给调用侧日志/诊断口径，当前不刷日志
  void source
  return { checked: rawFiles.length, written: result.writtenCount }
}
