/**
 * 扫描第 ⑥ 段：清理孤儿缩略图缓存（阶段 3-8 从 `doRunScan` 拆出）
 *
 * 缓存目录里 id 已不属于任何资产的 .webp（含缩略图队列 in-flight 恰好写出的竞态遗留）
 * 没有任何代码会再读它，留着只是白占磁盘。判据是「id 不在有效集合里」，
 * 而有效集合来自第 ⑤ 段对账后的库内容——所以这一段必须排在删除对账之后。
 */
import fs from 'node:fs'
import path from 'node:path'
import { createLogger } from '../core/logger.js'

const log = createLogger('scanner')

/**
 * 清理废弃的 blur 缓存和孤儿缩略图：cache/thumbs/<size>/ 下 id 已不存在于资产表的 .webp 文件。
 * 目录不存在（从未生成过该档）时静默跳过。
 */
export function cleanOrphanThumbs(validIds: Set<number>, cacheDir: string): void {
  const legacyBlurDir = path.join(cacheDir, 'thumbs', 'blur')
  try {
    fs.rmSync(legacyBlurDir, { recursive: true, force: true })
  } catch (err) {
    log.warn(`[scan] 清理已废弃的 blur 缩略图缓存失败: ${legacyBlurDir}`, err)
  }

  for (const size of ['grid', 'detail'] as const) {
    const dir = path.join(cacheDir, 'thumbs', size)
    let names: string[] = []
    try {
      names = fs.readdirSync(dir)
    } catch {
      continue // 目录不存在：还没生成过该档
    }
    for (const name of names) {
      if (!name.endsWith('.webp')) continue
      const id = Number(name.slice(0, -'.webp'.length))
      if (!Number.isInteger(id) || !validIds.has(id)) {
        // P2-2：单个孤儿缓存被占用（EPERM）不应中断整轮扫描——失败跳过，下次对账再清理
        try {
          fs.rmSync(path.join(dir, name), { force: true })
          log.info(`[scan] 清理孤儿缩略图: ${size}/${name}`)
        } catch (err) {
          log.warn(`[scan] 清理孤儿缩略图失败（跳过）: ${size}/${name}`, (err as Error).message)
        }
      }
    }
  }
}
