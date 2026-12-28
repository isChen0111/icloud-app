/**
 * CLI 扫描脚本
 *
 * 用法：npm run scan -- [--library <id>] [--no-thumbs]
 * 用途：不启动 Web 服务，单独执行一次全量扫描入库（调试 / 预热用）。
 *
 * 多库运行时（2026-12-17）：没有全局激活库，必须显式指定库：
 *   --library <id>  指定扫描哪个库；
 *   省略时：若注册表里只有一个库则自动使用它，否则报错列出可选库（避免扫错或扫默认空路径）。
 *
 * 队列收尾：默认等缩略图队列排空再退出；--no-thumbs 则不预热。
 */
import { listLibraries, getLibraryById } from './db/libraries.js'
import { libraryPathsOf, runWithLibrary } from './core/libraryRuntime.js'
import { closeDb } from './db/index.js'
import { wakeThumbnailQueue, waitForThumbnailIdle } from './pipeline/queue.js'
import { runLibraryScan, scanProgress } from './scanner/facade.js'
import { createLogger } from './core/logger.js'

const log = createLogger('scan-cli')
const noThumbs = process.argv.includes('--no-thumbs')

function resolveTargetLibrary() {
  const idx = process.argv.indexOf('--library')
  if (idx >= 0) {
    const id = Number(process.argv[idx + 1])
    if (!Number.isInteger(id) || id <= 0) {
      log.error('--library 需要一个正整数库 id')
      process.exit(1)
    }
    const lib = getLibraryById(id)
    if (!lib) {
      log.error(`照片库 #${id} 不存在`)
      process.exit(1)
    }
    return lib
  }
  const libs = listLibraries()
  if (libs.length === 1) return libs[0]!
  if (libs.length === 0) {
    log.error('尚未创建照片库，请先在网页端建库')
    process.exit(1)
  }
  const options = libs.map((l) => `#${l.id} ${l.name}`).join('、')
  log.error(`存在多个照片库，请用 --library <id> 指定要扫描的库：${options}`)
  process.exit(1)
}

const lib = resolveTargetLibrary()
log.info(`照片库：#${lib.id} ${lib.name} → ${lib.library_root}`)

const paths = libraryPathsOf(lib)
runWithLibrary(paths, () => {
  runLibraryScan(paths, 'manual', { enqueueThumbnails: !noThumbs })
    .then(async () => {
      log.info('扫描完成。', scanProgress)
      if (!noThumbs) {
        log.info('等待缩略图预热完成（Ctrl+C 可中断，已写入的缓存不会损坏）…')
        // 即使本轮扫描无变化，也唤醒一次以处理数据库中遗留的 pending 待办
        wakeThumbnailQueue()
        await waitForThumbnailIdle()
        log.info('缩略图预热完成。')
      }
      closeDb()
      process.exit(0)
    })
    .catch((err) => {
      log.error('扫描失败:', err)
      closeDb()
      process.exit(1)
    })
})
