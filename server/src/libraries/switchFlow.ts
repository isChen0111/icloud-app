/**
 * 热切换激活库（阶段 3-7 从 routes/libraries.ts 抽出）
 *
 * 顺序是硬性的，改一个都会留下「半切换」状态：
 *   停认证 → 停 watcher → 清缩略图队列 → 关旧库 DB → 复位各任务的会话状态
 *   → 落激活标记 → 切运行时路径 → 重开新库 DB → 增量扫描 → 起 watcher
 *
 * 为什么先关 DB 再切路径：better-sqlite3 的连接绑在具体文件上，
 * 先切路径再关，`closeDb()` 关的会是「新库那个还没打开的连接」，旧句柄泄漏。
 */
import { applyLibraryPaths } from '../context.js'
import { closeDbFor, getDb } from '../db/index.js'
import { setActiveLibrary } from '../db/libraries.js'
import { stopWatcher, startWatcher } from '../scanner/watcher.js'
import { runScan, scanProgress } from '../scanner/index.js'
import { clearThumbnailQueue } from '../pipeline/queue.js'
import { resetSyncState } from '../icloudpd/state.js'
import { stopAuth } from '../icloudpd/auth.js'
import { resetCloudDiffState } from '../clouddiff/state.js'
import { resetMigrateState } from '../migrate/state.js'
import { clearPrecheck } from '../migrate/index.js'
import { clearActiveReport } from '../clouddiff/store.js'
import { libraryPaths } from '../core/libraryRuntime.js'
import { createLogger } from '../core/logger.js'

const log = createLogger('libraries')

/** 切库 / 删激活库前的统一收尾（审查 C-15） */
export function prepareLibrarySwitch(): void {
  stopAuth()
  stopWatcher()
  clearThumbnailQueue()
  // 只关「旧库那一个」：池里可能还挂着其他用户正在看的库，clear 全部会让那些连接白白重开
  closeDbFor(libraryPaths().dbPath)
}

/**
 * 热切换激活库（共用逻辑）：
 * 停 watcher → 清缩略图队列 → 关旧 DB → 覆写 config → 重开新 DB → 增量扫描 → 启 watcher
 */
export function switchToLibrary(id: number): void {
  prepareLibrarySwitch()
  // 切库后同步状态复位（全局单例；否则新库 stats 会残留旧库的「同步完成/已下载 N 项」文案）
  resetSyncState()
  // 对比报告 / 回收区概览都按 cacheDir 归属，切库后旧报告必须丢弃（否则 runId 对不上新库）
  clearActiveReport()
  resetCloudDiffState()
  clearPrecheck()
  resetMigrateState()

  const lib = setActiveLibrary(id)
  applyLibraryPaths(lib)

  // 在返回给前端之前同步把扫描进度归到新库并标成 scanning：否则切库后的第一份
  // /api/stats 会因为 scanProgress.libraryId 还是旧库而返回 idle，前端 tasks 退到
  // 15 秒空闲轮询，界面停在「等待照片库检查」。
  scanProgress.libraryId = lib.id
  scanProgress.source = 'switch'
  scanProgress.status = 'scanning'
  scanProgress.message = '正在检查照片库变化…'
  scanProgress.totalFiles = 0
  scanProgress.scannedFiles = 0
  scanProgress.assetsFound = 0
  scanProgress.assetsAdded = 0
  scanProgress.assetsChanged = false
  scanProgress.livePairs = 0

  // 重开新库连接（建表/迁移），启动切库扫描：目录指纹没变时跳过全量，变化了才完整扫描
  getDb()
  void runScan('switch', { allowSkipUnchanged: true }).catch((err) => {
    scanProgress.status = 'error'
    scanProgress.message = (err as Error).message
    log.error(`[libraries] 切换后扫描失败: ${(err as Error).message}`)
  })
  startWatcher()
  log.info(`[libraries] 已切换激活库: ${lib.name} (${lib.library_root})`)
}
