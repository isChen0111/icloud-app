/**
 * 扫描第 ⑦ 段：缩略图队列收尾（阶段 3-8 从 `doRunScan` 拆出）
 *
 * 排在删除对账之后，因为「该生成多少张」必须以对账后的库内容为准。
 *
 * —— 缓存对账（F-07 系列修复）——
 * grid 缩略图已存在但 DB 仍 pending 的资产直接标记 done：ensureThumbnail 命中缓存时
 * 只返回文件、不写 DB，若状态曾丢失（早期生成成功但进程在写库前退出等）会永远卡在
 * pending → beginThumbnailBatch 的 preparing 永不收敛（前端 99% 转圈）。
 * 对账以缓存文件为权威补齐状态，再统计真正缺缓存的入队。
 */
import type Database from 'better-sqlite3'
import { beginThumbnailBatch, enqueueAsset } from '../pipeline/queue.js'
import { isCacheUsable, thumbCachePath } from '../pipeline/thumbnails.js'
import { createLogger } from '../core/logger.js'

const log = createLogger('scanner')

/**
 * @param enqueue false = 只对账不入队（cli-scan --no-thumbs：命令行进程扫完就退出，
 *                预热任务会被立即切断，不如直接不排队）
 */
export function finishThumbnails(db: Database.Database, cacheDir: string, enqueue: boolean): void {
  const pendingThumbs = db
    .prepare(`SELECT id, file_path, type, live_video FROM assets WHERE thumb_status = 'pending'`)
    .all() as { id: number; file_path: string; type: string; live_video: string | null }[]
  const reconcileDone = db.prepare(
    `UPDATE assets SET thumb_status='done', thumb_error=NULL WHERE id=? AND thumb_status='pending'`,
  )
  let reconciled = 0
  for (const r of pendingThumbs) {
    if (isCacheUsable(thumbCachePath('grid', r.id, cacheDir))) {
      reconcileDone.run(r.id)
      reconciled++
    }
  }
  if (reconciled > 0) {
    log.info(`[scan] 缓存对账：${reconciled} 个资产缩略图已存在，状态补记为 done（未入队）`)
  }

  const realPendingThumbs = db
    .prepare(`SELECT id, file_path, type FROM assets WHERE thumb_status = 'pending'`)
    .all() as { id: number; file_path: string; type: string }[]
  if (!enqueue) {
    log.info(`[scan] 跳过缩略图预热入队（--no-thumbs）：${realPendingThumbs.length} 个待生成`)
    return
  }
  beginThumbnailBatch()
  for (const r of realPendingThumbs) {
    enqueueAsset({ id: r.id, type: r.type as 'photo' | 'video' | 'live' })
  }
}
