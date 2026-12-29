/**
 * 照片库懒初始化（多库运行时，2026-12-17）
 *
 * 为什么不再在进程启动时只激活一个「全局激活库」：
 *   - 多用户可能同时浏览/同步不同的库，没有任何一个库是全局特殊的；
 *   - 启动时把所有库都打开会浪费内存/文件句柄（尤其库多时）；
 *   - 因此改为：某个库的第一个 owner 请求到达时懒初始化一次——确保目录存在、
 *     清理上次异常退出的临时文件、启动该库独立 watcher、触发一次增量扫描（后台执行不阻塞请求）。
 *
 * 幂等：每个库每个进程只初始化一次；删库时调用 forgetLibraryActivation 释放标记。
 * 测试面：只有 index.ts 显式调用 registerLibraryLifecycle(app) 时才会挂这个 hook；
 * 单测直接 registerLibraryScope(app) 不会意外启动 watcher/扫描。
 */
import type { FastifyInstance } from 'fastify'
import type { LibraryRow } from '../db/libraries.js'
import { libraryPathsOf, runWithLibrary } from './libraryRuntime.js'
import { ensureLibraryDirs } from '../context.js'
import { getDb } from '../db/index.js'
import { runLibraryScan, scanProgress, startLibraryWatch } from '../scanner/facade.js'
import { cleanStaleTempFiles } from '../pipeline/thumbnails.js'
import { wakeThumbnailQueue } from '../pipeline/queue.js'
import { cleanStaleImportTemp } from '../import/upload.js'
import { hydrateInterruptedSyncForLibrary } from '../icloudpd/syncProcessGuard.js'
import { createLogger } from './logger.js'

const log = createLogger('lifecycle')

const activated = new Set<number>()
const activating = new Set<number>()
/** 正在删除的库：期间拒绝任何新请求触碰它（删除独占锁的请求侧闸门） */
const deleting = new Set<number>()

export function isLibraryDeleting(libraryId: number): boolean {
  return deleting.has(libraryId)
}

export function beginLibraryDeletion(libraryId: number): void {
  deleting.add(libraryId)
}

export function endLibraryDeletion(libraryId: number): void {
  deleting.delete(libraryId)
}

/** 确保某个库已初始化（幂等；失败不标记，下次请求可重试） */
export function ensureLibraryActivated(lib: LibraryRow): void {
  if (activated.has(lib.id) || activating.has(lib.id)) return
  activating.add(lib.id)
  const paths = libraryPathsOf(lib)
  try {
    runWithLibrary(paths, () => {
      ensureLibraryDirs(lib)
      // 首次打开会跑 library.db 迁移（schema 版本管理）；已打开则直接复用池中连接
      getDb()
      // 上次后端异常中断的同步：启动恢复已清理遗留进程，这里把内存状态恢复成可「继续拉取」
      hydrateInterruptedSyncForLibrary(lib.id)
      cleanStaleTempFiles(undefined, lib.cache_dir)
      void cleanStaleImportTemp(lib.cache_dir).catch(() => undefined)
      startLibraryWatch(paths)
      // 重启恢复：内存调度投影已清空，但数据库里仍留着 pending 缩略图待办；
      // 先唤醒队列再触发启动扫描（扫描优先级高于后台预热，两者互不阻塞）。
      wakeThumbnailQueue(paths)
      void runLibraryScan(paths, 'startup', { allowSkipUnchanged: true }).catch((err) => {
        scanProgress.status = 'error'
        scanProgress.message = (err as Error).message
        log.error(`[lifecycle] 库 ${lib.name} 首次增量扫描失败: ${(err as Error).message}`)
      })
    })
    activated.add(lib.id)
    log.info(`[libraries] 懒初始化完成: ${lib.name} (id=${lib.id}, ${lib.library_root})`)
  } catch (err) {
    log.error(`[lifecycle] 库 ${lib.name} 初始化失败: ${(err as Error).message}`)
  } finally {
    activating.delete(lib.id)
  }
}

/** 删库时释放初始化标记（watcher/队列/DB/状态由 deleteFlow 按库释放） */
export function forgetLibraryActivation(libraryId: number): void {
  activated.delete(libraryId)
  activating.delete(libraryId)
}

/** 诊断/测试用：当前已懒初始化的库 id 列表 */
export function activatedLibraryIds(): number[] {
  return [...activated]
}

/**
 * 注册请求级激活钩子：必须排在 registerLibraryScope 之后、业务路由之前。
 * 只有 owner 请求才触发（managed 不进入库上下文，也不能触碰别人的库文件）。
 */
export async function registerLibraryLifecycle(app: FastifyInstance): Promise<void> {
  app.addHook('onRequest', async (request, reply) => {
    const scope = request.libraryScope
    if (!scope || scope.role !== 'owner') return
    if (deleting.has(scope.library.id)) {
      return reply.code(409).send({
        error: `照片库「${scope.library.name}」正在删除中，请稍候`,
        code: 'LIBRARY_DELETING',
      })
    }
    // 管理类操作不读照片内容，也不该为了「改个配置/删库/转归属」就把一个从未访问过的库
    // 懒初始化（建目录、起 watcher、触发启动扫描）。否则服务重启后直接删库，第一次请求
    // 会先被自己触发的扫描挡成 409。注意删库进行中的锁检查必须在跳过之前（上面已判）。
    const pathOnly = request.url.split('?')[0]!
    const managementOnly =
      (request.method === 'DELETE' && /^\/api\/libraries\/\d+$/.test(pathOnly)) ||
      (request.method === 'POST' && /^\/api\/libraries\/\d+\/transfer$/.test(pathOnly)) ||
      (request.method === 'PATCH' && /^\/api\/libraries\/\d+\/config$/.test(pathOnly))
    if (managementOnly) return
    ensureLibraryActivated(scope.library)
  })
}
