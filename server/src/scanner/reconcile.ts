/**
 * 扫描第 ⑤ 段：删除对账 + 空日期目录清理（阶段 3-8 从 `doRunScan` 拆出）
 *
 * 这一段决定了「磁盘上看不到的东西，敢不敢从库里删掉」。判据只有一条：**任何一项不确定都不删**。
 *   - 目录遍历不完整（readdir 失败 / 符号链接目录）→ 整轮跳过对账
 *   - 单个文件 stat 失败 → 进白名单，跳过这些 path 的孤儿判定
 *   - 跑过 SCAN_LIMIT 截断 → 整轮跳过对账（看到的集合本来就不全）
 *
 * 删除动作（DB 行 + FTS + 缩略图缓存）连同 `deleteAssetById` 一起放在这里：
 * 对账与单条删除用的是同一份「删干净」定义，分开写迟早会漏掉其中一项。
 */
import fs from 'node:fs'
import type Database from 'better-sqlite3'
import { getDb } from '../db/index.js'
import { thumbCachePath } from '../pipeline/thumbnails.js'
import { clearMarksPointingTo } from '../assets/duplicates.js'
import { bumpDataVersion } from '../db/dataVersion.js'
import { cancelAssetThumbnailWork } from '../pipeline/queue.js'
import { createLogger } from '../core/logger.js'
import type { LibraryPaths } from '../core/libraryRuntime.js'
import type { WalkResult } from '../core/fsWalk.js'
import type { PairGroup } from '../media/livePair.js'
import { deleteManifestPaths } from './manifest.js'
import { pruneEmptyDateDirs } from './prune.js'
import type { RawFile } from './types.js'

const log = createLogger('scanner')

/**
 * 「本轮一个媒体文件都没扫到，而库里有一批行」的行数下限。
 *
 * 低于它（小库、刚建的库）按「用户真的清空了」处理，照常对账；高于它一律当成
 * **照片盘没挂载 / 库路径指错**——这是本项目的真实故障模式（照片库可以整个放在
 * 移动硬盘或网络盘上，盘掉线后目录还在、就是空的）。
 */
export const EMPTY_SCAN_MIN_ROWS = 50

/**
 * 「这轮扫描看起来不是真的没有照片，而是根本没看到照片」。
 *
 * 判据只有一条：**本轮 0 个媒体资产** 且 库里行数 ≥ {@link EMPTY_SCAN_MIN_ROWS}。
 * 不按比例判（比如「本轮少于原库一半」）：用户真的删掉大半照片是合法操作，
 * 而「一个都没扫到」在正常使用里不会发生——删除是逐张的，全清得靠删库。
 */
export function isEmptyScanSuspicious(assetCount: number, dbRowCount: number): boolean {
  return assetCount === 0 && dbRowCount >= EMPTY_SCAN_MIN_ROWS
}

/**
 * 计算删除对账要清理的孤儿资产 id（R-03 抽出的纯函数，便于单测守住不变量）。
 *
 * 「孤儿」的定义非常严格：遍历完整 + 本轮确实扫描过该文件所在目录 + 该路径既没被
 * 扫描到、也不是 stat 失败（无法确认存在性）。任何一项不确定都不删。
 *
 * 外加一道「空扫描」保护（2026-12-15）：本轮 0 个媒体文件 + 库里有 ≥50 行时一律不删。
 * 原先只看「遍历完整不完整」，而空目录的遍历**是完整的** —— 盘没挂上就是这个形状，
 * 删下去等于整库归零，且行没了缩略图也没了，重新扫描还得靠那些文件回来（而它们不在
 * 正是因为盘不在）。代价：真把照片删光的用户要手动删库才收得干净，这个取舍是值的。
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
  if (isEmptyScanSuspicious(assetPaths.size, dbRows.length)) return []
  const orphanIds: number[] = []
  for (const r of dbRows) {
    if (!assetPaths.has(r.file_path) && !statFailed.has(r.file_path)) orphanIds.push(r.id)
  }
  return orphanIds
}

/**
 * 删除一个资产：DB 行 + FTS 索引 + 缩略图缓存 + **指向它的重复标记**。
 * 供删除对账、客户端删除 API、云端对齐清理三处复用。
 * 注意：缩略图队列 in-flight 恰好写出的文件会留一个孤儿 webp，
 * 由下次对账的 cleanOrphanThumbs 兜底清理。
 *
 * 【为什么清标记写在这里，而不是各个调用点】`dup_of` 指向的行一旦消失，
 * 被标记的那条就既不在照片墙（`dup_of IS NULL` 过滤掉了）、也不在「已处理」
 * 列表（那条 SQL 是 `JOIN assets k ON k.id = d.dup_of`，内连接，保留项没了就查不出来）
 * ——照片变成**任何界面都到不了的隐形行**，且没有任何按钮能撤销。
 * 这个不变量只有放在唯一的删除入口上才守得住：调用点会越加越多
 * （删除对账 / 客户端删除 / 云端对齐清理），每加一处就多一次漏的机会。
 *
 * @param cacheDir 不传取当前库（同步调用场景）；扫描里必须传本轮快照
 */
export function deleteAssetById(id: number, cacheDir?: string): void {
  const db = getDb()
  // 删除前取消该资产尚未开始的缩略图排队任务（已开始的由生成期修订/删行校验兜底丢弃）
  cancelAssetThumbnailWork(id)
  // 删除前先取出路径：清单里同时记录主资产与实况伴生视频，资产行删掉后就查不到了
  const row = db.prepare(`SELECT file_path, live_video FROM assets WHERE id = ?`).get(id) as
    { file_path: string; live_video: string | null } | undefined
  // 先清标记再删行：顺序反过来就查不到「刚才还指着它的是谁」了
  const clearedMarks = clearMarksPointingTo(db, [id])
  for (const size of ['grid', 'detail'] as const) {
    fs.rmSync(thumbCachePath(size, id, cacheDir), { force: true })
  }
  db.prepare(`DELETE FROM assets_fts WHERE rowid = ?`).run(id)
  const deleted = db.prepare(`DELETE FROM assets WHERE id = ?`).run(id).changes
  // 删除入口唯一：删掉一行或解除了指向它的重复标记，都算资产数据变化
  if (deleted > 0 || clearedMarks > 0) bumpDataVersion(db)
  if (row) deleteManifestPaths(db, [row.file_path, row.live_video])
}

export interface ReconcileArgs {
  db: Database.Database
  /** 本轮配对后的资产（以主资产路径对账，不是原始媒体路径） */
  assets: PairGroup<RawFile>[]
  statFailed: Set<string>
  /** SCAN_LIMIT<=0 且遍历完整时才为 true */
  enabled: boolean
  cacheDir: string
}

export interface ReconcileResult {
  /** 对账后的库内剩余资产（供孤儿缩略图清理判有效 id） */
  validIds: Set<number>
  /** 本轮清掉的孤儿数量 */
  orphanCount: number
}

/**
 * ⑤ 删除对账（P2+-1）：磁盘文件集合 vs DB 资产集合。
 *
 * 磁盘上已消失的文件 → 删资产记录 + FTS 索引 + 缩略图缓存，
 * 保证手动删文件/移动目录后照片墙不再显示「已不存在的图」。
 *
 * 以配对后的**主资产路径**对账，而非原始媒体路径。实况 MOV 虽仍存在于磁盘，
 * 但已作为照片资产的 live_video 附件；若它此前曾以独立视频入库，应清掉旧记录。
 */
export function reconcileMissingAssets({
  db,
  assets,
  statFailed,
  enabled,
  cacheDir,
}: ReconcileArgs): ReconcileResult {
  const assetPaths = new Set(assets.map((asset) => asset.image.relPath))
  const dbRows = db.prepare(`SELECT id, file_path FROM assets`).all() as { id: number; file_path: string }[]
  // 空扫描保护命中时什么都没删，必须说清原因：否则用户会以为「扫完了怎么照片还在」
  if (enabled && isEmptyScanSuspicious(assetPaths.size, dbRows.length)) {
    log.warn(
      `[scan] 本轮一个媒体文件都没扫到，而库里有 ${dbRows.length} 条资产——判定为照片盘未挂载或库路径异常，**已跳过删除对账**（资产行与缩略图都保留）`,
    )
  }
  const orphanIds = collectOrphanIds(dbRows, assetPaths, statFailed, enabled)
  const orphanSet = new Set(orphanIds)
  if (orphanIds.length > 0) {
    const delTx = db.transaction((ids: number[]) => {
      for (const id of ids) deleteAssetById(id, cacheDir)
    })
    delTx(orphanIds)
    log.info(`[scan] 删除对账：清理 ${orphanIds.length} 个已不存在于磁盘的资产`)
  }

  const validIds = new Set<number>()
  for (const r of dbRows) if (!orphanSet.has(r.id)) validIds.add(r.id)
  return { validIds, orphanCount: orphanIds.length }
}

/**
 * ⑤.5 清理空的日期目录（icloud/YYYY/MM/DD、import/YYYY/MM/DD）
 *
 * 只在「遍历完整」且「没有 SCAN_LIMIT 截断」时做 —— 与删除对账同一条件。
 * 理由相同：遍历不完整时看到的「空目录」可能只是没读进去，删了就是误删。
 * 动作本身是 rmdir（非空必失败），所以即使期间有文件写进来也删不掉东西。
 *
 * 副作用：删目录会触发 watcher 的 unlinkDir → 排一轮新的增量扫描。
 * 那轮发现没有空目录就结束，幂等无害；不为它引入「忽略自己造成的变更」这类状态标志。
 */
export function pruneEmptyDirs(lib: LibraryPaths, traversal: WalkResult, enabled: boolean): number {
  if (!enabled || traversal.emptyDirs.length === 0) return 0
  const pruned = pruneEmptyDateDirs(lib.root, traversal.emptyDirs)
  if (pruned.length > 0) {
    const head = pruned.slice(0, 5).join('、')
    const more = pruned.length > 5 ? ` 等 ${pruned.length} 个` : ''
    log.info(`[scan] 清理空日期目录：${head}${more}`)
  }
  return pruned.length
}
