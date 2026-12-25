/**
 * 扫描第 ① 段：收集媒体文件（阶段 3-8 从 `doRunScan` 拆出）
 *
 * 只做「磁盘上有什么」：递归遍历 → 按扩展名白名单筛 → stat 取源文件签名 →
 * 按目录日期倒序（新拍的先入库）。不读 DB、不判配对、不写库。
 *
 * 产出里带着 `statFailed` 与 `traversal`，是给第 ⑤ 段删除对账用的白名单原料：
 * 谁负责「看到什么」，谁就负责把「没看到的原因」一起交出去 —— 中间任何一段都不许
 * 自己重新判「这个文件到底还在不在」，否则对账的保守性会在半路失效。
 */
import fs from 'node:fs'
import path from 'node:path'
import PQueue from 'p-queue'
import { walkDirPool, type WalkResult } from '../core/fsWalk.js'
import { mediaKindOf } from '../core/mediaTypes.js'
import { createLogger } from '../core/logger.js'
import { parseDateFromDir } from '../metadata/index.js'
import type { LibraryPaths } from '../core/libraryRuntime.js'
import { resourceProfile } from '../core/resources.js'
import { scanProgress } from './state.js'
import { fingerprintMediaPaths } from './fingerprint.js'
import type { RawFile } from './types.js'

const log = createLogger('scanner')

/**
 * 收集阶段并发上限：由 `core/resources.ts` 的资源画像按本机 CPU 推导
 * （2026-12-17 起不再写死 16/32）：目录遍历与文件 stat 交给 PQueue 控并发，
 * 避免 SSD 被瞬时压满或 HDD 过度寻道；低配机自动降档，高配机可放开。
 */
const WALK_CONCURRENCY = resourceProfile.scan.walkConcurrency
const STAT_CONCURRENCY = resourceProfile.scan.statConcurrency

/** 第 ① 段的产出 */
export interface CollectResult {
  /** 已按目录日期倒序排好、并按 SCAN_LIMIT 截断的待入库文件 */
  files: RawFile[]
  /**
   * stat 失败的文件（相对库根的路径）。R-03 修复：
   * 这些文件在磁盘上大概率仍然存在（只是瞬时不可读 / 被占用），因此
   *   - 本轮不参与入库（拿不到签名）
   *   - 必须从删除对账中排除，否则会被判为孤儿 → 删 DB 行 + FTS + 缩略图，
   *     文件还在、记录没了；下次重扫会以「新 id」复活，用户的忽略/失败状态全丢。
   */
  statFailed: Set<string>
  /** 原始遍历结果（含 errors 与 emptyDirs，后者给空日期目录清理用） */
  traversal: WalkResult
  /** 遍历是否完整（没有任何 readdir 失败）；不完整 → 本轮不许做删除对账 */
  traversalComplete: boolean
  /** 磁盘上真实见到的媒体文件总数（截断前，用于日志/诊断） */
  seenMediaFiles: number
  /** 本次见到的媒体相对路径指纹（完整扫描成功后写入 app_meta，供切库快速判断是否变化） */
  fingerprint: string
}

/**
 * 遍历 + 分类 + 取签名。
 *
 * @param lib   本轮扫描的库路径快照（整轮共用一份，中途切库不受影响）
 * @param limit SCAN_LIMIT>0 时只取前 N 个（测试/调试用；此时调用方必须放弃删除对账）
 */
export async function collectMediaFiles(
  lib: LibraryPaths,
  limit: number,
  options: { silent?: boolean } = {},
): Promise<CollectResult> {
  const ownerLibraryId = lib.libraryId ?? 0
  // 扫描中途切库时，新库的扫描会重设 scanProgress.libraryId；旧 collect 的进度
  // 不能反向覆盖新库状态（切走后的写库放弃由 scanLibrary 的 librarySwitchedAway 负责）。
  const reportProgress = (scanned: number, total: number, message: string): void => {
    if (options.silent) return
    if (scanProgress.libraryId !== ownerLibraryId) return
    scanProgress.totalFiles = total
    scanProgress.scannedFiles = scanned
    scanProgress.message = message
  }
  // 单趟遍历 + stat：遍历期间还不知道媒体总数，先明确展示「正在遍历目录…」。
  reportProgress(0, 0, '正在遍历目录…')

  const allFiles: RawFile[] = []
  const statFailed = new Set<string>()
  const statQueue = new PQueue({ concurrency: STAT_CONCURRENCY })
  let mediaSeen = 0
  let statDone = 0
  // 遍历结束（拿到候选总数）之前保持 0；结束后才切换成「已检查 N / M」。
  let candidateTotal = 0

  const reportStatDone = (): void => {
    if (candidateTotal > 0) {
      reportProgress(statDone, candidateTotal, `正在检查文件 ${statDone}/${candidateTotal}`)
    } else {
      reportProgress(statDone, 0, '正在遍历目录…')
    }
  }

  // 目录遍历与文件 stat 重叠执行：发现媒体文件就立刻排队取签名，不再等整棵目录树走完。
  // 口径仍由 core/fsWalk.ts 定义（隐藏目录、符号链接、errors、emptyDirs 与串行版一致）。
  const traversal = await walkDirPool(lib.root, {
    concurrency: WALK_CONCURRENCY,
    onFile: (absPath, knownStat) => {
      const kind = mediaKindOf(absPath)
      if (kind === null) return
      mediaSeen++
      const relPath = path.relative(lib.root, absPath)
      const fileName = path.basename(absPath)
      void statQueue
        .add(async () => {
          try {
            // F-03 修复：收集源文件签名（size + mtimeMs）。stat 是轻量元信息查询（不读内容）；
            // stat 失败（文件瞬时不可读）跳过本文件，watcher 会再触发。
            const st = knownStat ?? (await fs.promises.stat(absPath))
            allFiles.push({
              absPath,
              relPath,
              fileName,
              kind,
              size: st.size,
              mtimeMs: Math.trunc(st.mtimeMs),
            })
          } catch {
            statFailed.add(relPath)
          } finally {
            statDone++
            // 每 200 个更新一次进度，保持与之前「边检查边上报」一致的可见性。
            if (statDone % 200 === 0) reportStatDone()
          }
        })
        .catch((err) => {
          log.warn(`[scan] stat 任务异常: ${(err as Error).message}`)
        })
    },
  })

  const traversalComplete = traversal.errors.length === 0
  if (!traversalComplete) {
    log.warn(`[scan] 目录遍历不完整，${traversal.errors.length} 个目录无法读取；本次将跳过删除对账`)
    for (const error of traversal.errors) log.warn(`[scan] 无法读取目录: ${error}`)
  }

  // 目录已经走完，此时候选总数已知：立刻把「正在遍历目录…」切到「N / 总数」。
  candidateTotal = mediaSeen
  reportProgress(statDone, candidateTotal, `正在检查文件 ${statDone}/${candidateTotal}`)
  await statQueue.onIdle()
  // 收尾补齐不足 200 的尾数与总数（空目录/空库也把计数归零到一致口径）
  reportProgress(candidateTotal, candidateTotal, `正在检查文件 ${candidateTotal}/${candidateTotal}`)

  if (statFailed.size > 0) {
    // 只汇总一行，避免损坏目录下上千文件刷屏；具体路径交给删除对账白名单兜底
    log.warn(`[scan] ${statFailed.size} 个文件 stat 失败（本轮跳过入库与删除对账）`)
  }

  // 并发任务完成顺序不稳定：先按相对路径排序，再做「目录日期倒序」优先级排序，
  // 保证同一天/无日期路径下的入库顺序确定（不同平台/不同轮次结果一致）。
  allFiles.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0))

  // iCloudPD 常用 YYYY/MM/DD 目录结构。优先处理目录日期较新的媒体，
  // 让最新年份更早入库；同一天与无日期路径保持稳定的字典序。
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

  const fingerprint = fingerprintMediaPaths(allFiles.map((f) => f.relPath))

  // 测试/调试用：限制扫描数量（SCAN_LIMIT 环境变量），验证管线时避免全量等待
  const files = limit > 0 ? prioritizedFiles.slice(0, limit) : prioritizedFiles
  // 调试截断时进度口径以最终纳入本轮的文件数为准；常规 limit=0 与 candidateTotal 一致
  reportProgress(files.length, files.length, `正在检查文件 ${files.length}/${files.length}`)

  return { files, statFailed, traversal, traversalComplete, seenMediaFiles: allFiles.length, fingerprint }
}
