/**
 * 性能安全预设的持久化与运行时应用。
 *
 * 预设是「机器级」全局设置（不是某个照片库的属性），存 meta.db 的 app_settings 键值表：
 *   - auto         ：按本机硬件推导预算（默认）；
 *   - conservative ：少占资源，给桌面/其他软件让路；
 *   - performance  ：批量处理加速。
 *
 * 启动时读取并应用；运行中切换通过 setPerformancePreset 写入后立即作用于之后派发的任务，
 * 不中断已在运行的任务（动态缩容靠自然消化）。
 */
import type Database from 'better-sqlite3'
import { getMetaDb } from '../db/libraries.js'
import {
  applyPerformancePresetToProfile,
  getPerformancePreset as getResourcesPreset,
  isPerformancePreset,
  resourceProfile,
  taskSlots,
  type PerformancePreset,
} from './resources.js'
import { resourceScheduler } from './resourceScheduler.js'
import { reconfigureAdaptiveBackground } from '../pipeline/queue.js'
import { setHeavyConcurrency } from '../pipeline/thumbnails.js'
import { createLogger } from './logger.js'

const log = createLogger('performance')

const SETTING_KEY = 'performance_preset'

export function readStoredPerformancePreset(db: Database.Database): string | null {
  try {
    const row = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(SETTING_KEY) as
      | { value: string }
      | undefined
    return row?.value ?? null
  } catch {
    return null
  }
}

export function writeStoredPerformancePreset(db: Database.Database, preset: string): void {
  db.prepare(
    `INSERT INTO app_settings(key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(SETTING_KEY, preset)
}

/** 当前生效的预设（与 resources.ts 中的状态保持同一来源） */
export function getPerformancePreset(): PerformancePreset {
  return getResourcesPreset()
}

/** 把预设同步到运行中的进程预算、调度器、自适应控制器与各安全阀 */
export function applyPerformancePreset(preset: PerformancePreset): void {
  applyPerformancePresetToProfile(preset)
  const thumb = resourceProfile.thumb
  resourceScheduler.reconfigure({
    totalCapacity: thumb.total,
    interactiveReserved: thumb.interactive,
    sharedInitial: thumb.backgroundInitial,
    sharedMin: thumb.backgroundMin,
    sharedMax: thumb.backgroundMax,
    scanMaxConcurrent: resourceProfile.scan.maxConcurrent,
    thumbnailBackgroundMax: thumb.backgroundMax,
  })
  reconfigureAdaptiveBackground(thumb.backgroundInitial, thumb.backgroundMin, thumb.backgroundMax)
  setHeavyConcurrency(resourceProfile.heavy.concurrency)
  taskSlots.setLimit(resourceProfile.tasks.maxConcurrent)
}

/** 启动时调用（getMetaDb 迁移完成之后）：读取已保存预设并应用，无效/缺失则回到 auto */
export function initializePerformancePreset(db: Database.Database = getMetaDb()): PerformancePreset {
  const stored = readStoredPerformancePreset(db)
  const preset = isPerformancePreset(stored) ? stored : 'auto'
  applyPerformancePreset(preset)
  log.info(`性能预设已应用：${preset}`)
  return preset
}

/** 运行时切换预设：写库成功后立即生效，返回最终生效的预设 */
export function setPerformancePreset(
  preset: PerformancePreset,
  db: Database.Database = getMetaDb(),
): PerformancePreset {
  if (!isPerformancePreset(preset)) throw new Error(`无效的性能预设：${String(preset)}`)
  writeStoredPerformancePreset(db, preset)
  applyPerformancePreset(preset)
  log.info(`性能预设已切换：${preset}`)
  return preset
}