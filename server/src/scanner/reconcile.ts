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
import { createLogger } from '../core/logger.js'
import type { LibraryPaths } from '../core/libraryRuntime.js'
import type { WalkResult } from '../core/fsWalk.js'
import type { PairGroup } from './pair.js'
import { pruneEmptyDateDirs } from './prune.js'
import type { RawFile } from './types.js'

const log = createLogger('scanner')

/**
 * 计算删除对账要清理的孤儿资产 id（R-03 抽出的纯函数，便于单测守住不变量）。
 *
 * 「孤儿」的定义非常严格：遍历完整 + 本轮确实扫描过该文件所在目录 + 该路径既没被
 * 扫描到、也不是 stat 失败（无法确认存在性）。任何一项不确定都不删。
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
  const orphanIds: number[] = []
  for (const r of dbRows) {
    if (!assetPaths.has(r.file_path) && !statFailed.has(r.file_path)) orphanIds.push(r.id)
  }
  return orphanIds
}

/**
 * 删除一个资产：DB 行 + FTS 索引 + 缩略图缓存。
 * 供删除对账与客户端删除 API 复用。
 * 注意：缩略图队列 in-flight 恰好写出的文件会留一个孤儿 webp，
 * 由下次对账的 cleanOrphanThumbs 兜底清理。
 *
 * @param cacheDir 不传取当前库（同步调用场景）；扫描里必须传本轮快照
 */
export function deleteAssetById(id: number, cacheDir?: string): void {
  const db = getDb()
  for (const size of ['grid', 'detail'] as const) {
    fs.rmSync(thumbCachePath(size, id, cacheDir), { force: true })
  }
  db.prepare(`DELETE FROM assets_fts WHERE rowid = ?`).run(id)
  db.prepare(`DELETE FROM assets WHERE id = ?`).run(id)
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
export function reconcileMissingAssets({ db, assets, statFailed, enabled, cacheDir }: ReconcileArgs): ReconcileResult {
  const assetPaths = new Set(assets.map((asset) => asset.image.relPath))
  const dbRows = db.prepare(`SELECT id, file_path FROM assets`).all() as { id: number; file_path: string }[]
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
