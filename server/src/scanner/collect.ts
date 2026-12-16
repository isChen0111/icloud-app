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
import { walkDir, type WalkResult } from '../core/fsWalk.js'
import { mediaKindOf } from '../core/mediaTypes.js'
import { createLogger } from '../core/logger.js'
import { yieldEvery } from '../core/async.js'
import { parseDateFromDir } from '../metadata/index.js'
import type { LibraryPaths } from '../core/libraryRuntime.js'
import { scanProgress } from './state.js'
import { fingerprintMediaPaths } from './fingerprint.js'
import type { RawFile } from './types.js'

const log = createLogger('scanner')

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
export async function collectMediaFiles(lib: LibraryPaths, limit: number): Promise<CollectResult> {
  const traversal = await walkDir(lib.root)
  const absPaths = traversal.files
  const traversalComplete = traversal.errors.length === 0
  if (!traversalComplete) {
    log.warn(`[scan] 目录遍历不完整，${traversal.errors.length} 个目录无法读取；本次将跳过删除对账`)
    for (const error of traversal.errors) log.warn(`[scan] 无法读取目录: ${error}`)
  }

  const allFiles: RawFile[] = []
  const statFailed = new Set<string>()
  let statIndex = 0
  for (const abs of absPaths) {
    // R-19：stat 是同步调用（比 promises 版快一个量级，20k 文件约 1~2 秒），
    // 单次耗时可忽略，但整轮连续执行仍会占住事件循环；每 200 个让出一次，
    // 前端轮询 /api/stats 与其它接口在扫描期间照常响应。
    await yieldEvery(++statIndex, 200)
    // 扩展名口径见 core/mediaTypes.ts（与导入链路共用同一份白名单）
    const kind = mediaKindOf(abs)
    if (kind === null) continue
    const relPath = path.relative(lib.root, abs)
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
    allFiles.push({ relPath, absPath: abs, fileName: path.basename(abs), kind, size, mtimeMs })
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

  const fingerprint = fingerprintMediaPaths(allFiles.map((f) => f.relPath))

  // 测试/调试用：限制扫描数量（SCAN_LIMIT 环境变量），验证管线时避免全量等待
  const files = limit > 0 ? prioritizedFiles.slice(0, limit) : prioritizedFiles
  scanProgress.totalFiles = files.length
  scanProgress.scannedFiles = 0

  return { files, statFailed, traversal, traversalComplete, seenMediaFiles: allFiles.length, fingerprint }
}
