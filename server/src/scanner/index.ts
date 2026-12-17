/**
 * 目录扫描 + 实况配对 + 元数据入库（入库流水线）的**门面与编排**
 *
 * 阶段 3-8 把原来那个 ~700 行的 `doRunScan` 拆成七段，每段一个文件，这里只留顺序、
 * 互斥和进度状态：
 *
 *   ① `collect.ts`       遍历目录、按扩展名筛、stat 取签名（→ RawFile[] + statFailed）
 *   ②′ `probe.ts`        实况 UUID 探测（顺手把元数据也读进缓存，后面不再读第二遍）
 *   ② `pair.ts`          实况配对：UUID 优先、文件名兜底
 *   ③④ `ingest.ts`       提取元数据 + UPSERT 入库 + FTS 同步
 *   ⑤ `reconcile.ts`     删除对账 + 空日期目录清理
 *   ⑥ `orphanThumbs.ts`  清理 id 已不属于任何资产的缩略图缓存
 *   ⑦ `finalize.ts`      缩略图状态对账 + 批量入队
 *
 * 顺序不能换，每一段都吃掉上一段的产出、并把「没做到的原因」一并交给下一段：
 *   - ① 交出 statFailed，⑤ 才不会把「读不到」当成「已消失」；
 *   - ②′ 交出 UUID，② 才有第一判据，③④ 才有实况配对结果可写；
 *   - ⑤ 交出 validIds，⑥ 才知道哪些缓存该清；
 *   - ③④ 决定「还差多少张缩略图」，⑦ 才能只给真正缺的入队。
 *
 * 幂等性：以 file_path 为唯一键，重复扫描不会产生重复行。
 * 进度：progress 对象写入内存（`scanner/state.ts`），/api/scan 可查询。
 */
import { config } from '../config.js'
import { getDb } from '../db/index.js'
import { pairLiveAssets } from './pair.js'
import { resetThumbnailProgress } from '../pipeline/queue.js'
import { createLogger } from '../core/logger.js'
import { libraryPaths, mountedLibraryPaths, runWithLibrary } from '../core/libraryRuntime.js'
import type { LibraryPaths } from '../core/libraryRuntime.js'
import { collectMediaFiles } from './collect.js'
import { probeAll } from './probe.js'
import { ingestAssets, loadExistingMeta, loadLiveVideoCidHints } from './ingest.js'
import { pruneEmptyDirs, reconcileMissingAssets } from './reconcile.js'
import { cleanOrphanThumbs } from './orphanThumbs.js'
import { finishThumbnails } from './finalize.js'
import { saveStoredFingerprint } from './fingerprint.js'
import {
  diffManifest,
  hasManifestChanges,
  markManifestIncomplete,
  readManifestHeader,
  readMediaManifest,
  saveMediaManifest,
  unchangedKeysOf,
  validateManifest,
  type ManifestDiff,
  type MediaManifestEntry,
} from './manifest.js'

const log = createLogger('scanner')

// 扫描状态在 ./state.ts（阶段 3-1）：core/jobs.ts 只依赖叶子模块。
// 这里重新导出，既有 `import { scanProgress } from '../scanner/index.js'` 全部照旧可用。
import { scanProgress, type ScanSource } from './state.js'

export { scanProgress, type ScanSource }

// 这几个符号改造前就是从本文件导出的，测试与调用方一直在用；实现已搬走，出口不变。
export { walkDir, type WalkResult } from '../core/fsWalk.js'
export { collectOrphanIds, deleteAssetById } from './reconcile.js'
export type { RawFile, ExistingMeta, ProbeCache } from './types.js'

export interface RunScanOptions {
  /**
   * 是否把待生成的缩略图入队预热（默认 true）。
   * R-20：cli-scan 加 --no-thumbs 时传 false —— 命令行进程扫完就退出，
   * 预热任务会被立即切断，不如直接不排队。
   */
  enqueueThumbnails?: boolean
  /**
   * 清单有效且差异为空时，是否允许跳过探测/入库/删除对账（只补缩略图）。
   * 自动扫描（启动/切库/watcher/导入/迁移）默认 true；手动/云端对齐默认 false。
   */
  allowSkipUnchanged?: boolean
  /** 兼容旧调用：等价于 allowSkipUnchanged（新代码用 allowSkipUnchanged） */
  skipIfUnchanged?: boolean
  /** 是否复用清单/库内签名跳过未变化文件的元数据探测（默认 true） */
  reuseManifest?: boolean
  /** 忽略所有签名复用，强制全量重探（手动重新扫描兜底） */
  forceReprobe?: boolean
}

/** 扫描串行链尾（见 runScan） */
let scanChain: Promise<void> = Promise.resolve()
/** 已排入 scanChain 尚未结束的扫描数（含正在执行与排队） */
let pendingScanCount = 0

/** 是否有扫描正在执行或已排队（watcher 调度用） */
export function isScanBusy(): boolean {
  return pendingScanCount > 0 || scanProgress.status === 'scanning'
}

/** 等待当前扫描链全部结束（watcher 在扫描忙时挂起一次，空闲后重新判断，不做轮询重试） */
export function waitForScanIdle(): Promise<void> {
  return scanChain
}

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
export function runScan(
  source: Exclude<ScanSource, 'idle'> = 'manual',
  options: RunScanOptions = {},
): Promise<void> {
  pendingScanCount++
  const next = scanChain.then(
    () => doRunScan(source, options),
    // 上一轮失败也要继续跑这一轮（否则一次 error 会把后续扫描永久卡死）
    () => doRunScan(source, options),
  )
  // 链尾吞掉错误：只影响「排在它后面的」能否继续，本轮的拒绝仍通过 next 返回给调用方
  scanChain = next.then(
    () => {
      pendingScanCount--
    },
    () => {
      pendingScanCount--
    },
  )
  return next
}

/**
 * 本轮扫描开始之后是否已经被切库切走。
 *
 * 用 `mountedLibraryPaths()`（**忽略请求作用域**，永远回答「后台任务实际挂在哪个库」）
 * 对比，不能用 `libraryPaths()`：扫描本身已被 `runWithLibrary` 钉在 lib 上，
 * 后者永远返回同一个库，问不出「用户已经切走了」。
 *
 * 切走了就整段放弃写库——不是客气，是因为 `prepareLibrarySwitch()` 会把这个库的连接
 * 关掉，继续写只会抛 `database is closed`，且写进去也没有任何界面再看得到它。
 */
function librarySwitchedAway(lib: LibraryPaths): boolean {
  const mounted = mountedLibraryPaths()
  if (mounted.dbPath === lib.dbPath) return false
  // 切走之后新库可能已经登记了自己的扫描状态：只允许还属于旧库的进度被改掉，
  // 否则旧扫描收尾会把新库的 scanning/done 覆盖成「已放弃」。
  if (scanProgress.libraryId === (lib.libraryId ?? 0)) {
    scanProgress.status = 'done'
    scanProgress.message = '扫描已放弃：期间切换了照片库（本轮未写库）'
  }
  log.warn(`[scan] 扫描期间切库（库 ${lib.libraryId ?? '无'} → ${mounted.libraryId ?? '无'}），本轮放弃写库`)
  return true
}

/**
 * 实际扫描：按七段顺序编排。可重复调用（增量幂等）。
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
  /**
   * 本轮扫描所属的库（阶段 3-4）。
   *
   * 整轮扫描是分钟级的长任务，期间用户可能切库。所有路径都从这一份快照读，
   * 而不是每处各自去问「当前库是谁」——否则同一轮里前半段走旧库、后半段走新库，
   * 台账与缩略图缓存会串到另一个库上去。
   */
  const lib = libraryPaths()
  // 光有快照不够：`getDb()` 是「每次属性访问都重新解析当前库」的代理，切库改的是
  // 全局 current，于是快照只护住了遍历用的 root/cacheDir，入库那一半会跟着换库走
  // （2026-12-15 实测：空库 `33333` 的库里躺进了 `我的相册` 的全部 12196 条资产）。
  // 整轮跑在 lib 的作用域里，`libraryPaths()` / `getDb()` 就都钉死在 lib 上。
  return runWithLibrary(lib, () => scanLibrary(source, options, lib))
}

/** 真正的一轮扫描（在 lib 的作用域内执行，只由 doRunScan 调用） */
async function scanLibrary(
  source: Exclude<ScanSource, 'idle'>,
  options: RunScanOptions,
  lib: LibraryPaths,
): Promise<void> {
  const allowSkipUnchanged = options.allowSkipUnchanged ?? options.skipIfUnchanged ?? source !== 'manual'
  const forceReprobe = options.forceReprobe === true
  const reuseManifest = forceReprobe ? false : (options.reuseManifest ?? true)

  // 在任何 await 之前先把进度归到本轮库上：切库后第一份 /api/stats 必须看到
  // scanning（活跃轮询 1.5s），不能因为清单检查期间 libraryId 还是旧库而返回 idle，
  // 让前端退到 15s 空闲轮询。
  scanProgress.source = source
  scanProgress.libraryId = lib.libraryId ?? 0
  scanProgress.runId++
  scanProgress.status = 'scanning'
  scanProgress.message = allowSkipUnchanged ? '正在检查照片库变化…' : '正在遍历目录…'
  scanProgress.totalFiles = 0
  scanProgress.scannedFiles = 0
  scanProgress.assetsFound = 0
  scanProgress.assetsAdded = 0
  scanProgress.assetsChanged = false
  scanProgress.livePairs = 0

  try {
    // ① 收集：磁盘上有什么（截断前/后都记在进度里）
    const collected = await collectMediaFiles(lib, config.scanLimit)
    const { files, statFailed, traversal, traversalComplete } = collected
    if (librarySwitchedAway(lib)) return

    const db = getDb()
    const existingMeta = loadExistingMeta(db)

    // 清单校验：只有上次完整成功、遍历完整、无 stat 失败、且与 assets 覆盖一致才可信任
    const manifestHeader = readManifestHeader(db)
    const manifestEntries =
      manifestHeader?.complete === true ? readMediaManifest(db) : new Map<string, MediaManifestEntry>()
    const manifestValidation = validateManifest(
      db,
      {
        traversalComplete,
        statFailedCount: statFailed.size,
        scanLimit: config.scanLimit,
      },
      manifestEntries,
    )
    const manifestUsable = manifestValidation.ok
    let diff: ManifestDiff | null = null
    if (manifestUsable) {
      diff = diffManifest(files, manifestEntries)
    } else {
      log.info(`[scan] 清单不可用（${manifestValidation.reason}），本轮完整重探并重建`)
    }

    // 无变化快速通道：只补缩略图，不探测/不入库/不对账。缩略图收尾失败则退回完整流水线。
    if (manifestUsable && diff && allowSkipUnchanged && !forceReprobe && !hasManifestChanges(diff)) {
      try {
        finishThumbnails(db, lib.cacheDir, options.enqueueThumbnails !== false)
        scanProgress.status = 'done'
        scanProgress.totalFiles = files.length
        scanProgress.scannedFiles = files.length
        scanProgress.assetsFound = files.length
        scanProgress.assetsAdded = 0
        scanProgress.assetsChanged = false
        scanProgress.livePairs = 0
        scanProgress.message = '照片库无变化，跳过扫描'
        log.info(`[scan] ${scanProgress.message}（${files.length} 个媒体文件，触发源 ${source}，清单无差异）`)
        return
      } catch (err) {
        log.warn(`[scan] 无变化快路径的缩略图收尾失败，退回完整扫描: ${(err as Error).message}`)
      }
    }

    if (manifestUsable && diff) {
      log.info(
        `[scan] 清单差异：新增 ${diff.added.length}、变化 ${diff.changed.length}、删除 ${diff.deleted.length}` +
          `（触发源 ${source}${forceReprobe ? '，强制重探' : ''}）`,
      )
    }
    if (forceReprobe) log.info(`[scan] 手动强制重探：忽略所有签名复用（${files.length} 个媒体文件）`)

    scanProgress.message = '正在遍历目录…'
    resetThumbnailProgress()

    // ②′ 探测：未变化的主资产按签名复用；未变化的实况伴生视频按清单 + 已记录 UUID 复用。
    // 清单不可信、强制重探或没有提示的伴生视频一律重新探测。
    const liveVideoCidHints = new Map<string, string | null>()
    if (manifestUsable && reuseManifest && !forceReprobe && diff) {
      const unchanged = unchangedKeysOf(files, diff)
      for (const [key, cid] of loadLiveVideoCidHints(db)) {
        if (unchanged.has(key)) liveVideoCidHints.set(key, cid)
      }
    }
    // 探测阶段重新上报自己的进度（probed/probeTotal）：收集段把 scannedFiles
    // 走到了文件总数，这里必须归零，否则 probeAll 的第一次进度回写会从 1 开始倒退。
    scanProgress.scannedFiles = 0
    const probe = await probeAll(files, existingMeta, {
      forceReprobe,
      liveVideoCidHints: reuseManifest && manifestUsable ? liveVideoCidHints : undefined,
    })

    // ② 配对：UUID 优先、文件名兜底（判据与取舍见 scanner/pair.ts）
    const { assets, livePairs } = pairLiveAssets(files, (f) => probe.cidOf.get(f.relPath) ?? null)
    scanProgress.livePairs = livePairs

    // 进入 ③ 前把文案切走：否则会停在「读取实况标识 N/N」，让入库阶段看起来没开始
    scanProgress.message = '正在写入元数据…'

    // 写入之前最后一道闸：遍历与探测都是长任务，用户可能刚在这几秒里切了库。
    // 切走了就整段放弃——这一轮的行写进去也没有任何界面会再显示它（库里已经换成新库了）。
    if (librarySwitchedAway(lib)) return

    // ③④ 提取元数据 + 入库（每 200 行一个事务）
    const ingestResult = await ingestAssets({
      db,
      assets,
      existingMeta,
      probe,
      cacheDir: lib.cacheDir,
      forceReprobe,
    })

    // ⑤ 删除对账 + ⑤.5 空目录清理：SCAN_LIMIT 或遍历不完整时一律不动手
    const reconcileSafe = config.scanLimit <= 0 && traversalComplete
    // 入库（每 200 行一个事务）之后仍可能已经切库；对账是删除动作，
    // 更要确认「我这一轮确实还是这个库的人」，不让它去删新库的行
    if (librarySwitchedAway(lib)) return
    const { validIds, orphanCount } = reconcileMissingAssets({
      db,
      assets,
      statFailed,
      enabled: reconcileSafe,
      cacheDir: lib.cacheDir,
    })
    // 本轮是否改过资产数据：新增/修正写入过行，或删除对账清掉了孤儿。
    // 前端扫描完成后只在确实改过数据时重建照片墙，无变化（尤其切库后的快速检查）不再二次刷新。
    scanProgress.assetsChanged = ingestResult.writtenCount > 0 || orphanCount > 0
    pruneEmptyDirs(lib, traversal, reconcileSafe)

    // ⑥ 清孤儿缩略图（以⑤之后的有效 id 为准）
    cleanOrphanThumbs(validIds, lib.cacheDir)

    // ⑦ 缩略图状态对账 + 入队
    finishThumbnails(db, lib.cacheDir, options.enqueueThumbnails !== false)

    // 完整扫描（且遍历完整、无 stat 失败）才更新旧指纹（保留给现有兼容逻辑）
    if (reconcileSafe && statFailed.size === 0) {
      saveStoredFingerprint(db, collected.fingerprint, collected.seenMediaFiles)
    }

    // 扫描清单写回：
    //   - 清单原本有效且差异为空（强制重探/手动对账但磁盘未变）→ 不写，保持稳态零写入；
    //   - 清单原本不可信或磁盘有差异 → 事务内整体替换并置 complete；
    //   - 有跳过不可读资产 → 标 incomplete，下次重探，避免把没入库的文件当成「已对账」。
    const manifestCanSave = reconcileSafe && statFailed.size === 0 && ingestResult.skippedUnreadable === 0
    if (manifestCanSave) {
      if (!manifestUsable || (diff !== null && hasManifestChanges(diff))) {
        saveMediaManifest(db, files)
      }
    } else if (ingestResult.skippedUnreadable > 0) {
      markManifestIncomplete(db)
    }

    scanProgress.status = 'done'
    const added = scanProgress.assetsAdded
    const addedText = added > 0 ? `，新增 ${added} 个` : ''
    scanProgress.message = traversalComplete
      ? `扫描完成：共 ${scanProgress.assetsFound} 个媒体资产${addedText}，${livePairs} 个实况照片`
      : `扫描完成但目录遍历不完整：共 ${scanProgress.assetsFound} 个媒体资产${addedText}，${livePairs} 个实况照片；已跳过删除对账`
    log.info(scanProgress.message)
  } catch (err) {
    // 切库会把旧库连接关掉；由此引发的异常属于「本轮已作废」，静默结束，
    // 不覆盖新库的扫描进度，也不把错误抛给上层 catch 去改写顶栏状态。
    if (mountedLibraryPaths().dbPath !== lib.dbPath) {
      log.warn(`[scan] 扫描期间切库，本轮中止: ${(err as Error).message}`)
      return
    }
    // 容错：任何异常都收敛为可查询的 error 状态并上抛（/api/scan 的 catch 会接到）
    scanProgress.status = 'error'
    scanProgress.message = `扫描失败：${(err as Error).message}`
    log.error('[scan] failed:', err)
    throw err
  }
}
