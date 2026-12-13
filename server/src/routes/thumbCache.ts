/**
 * 缩略图缓存治理路由（目前只有详情大图一档）。
 *
 * 端点：
 *   GET  /api/thumb-cache/detail   统计（张数 / 字节 / 保留天数）
 *   POST /api/thumb-cache/detail/cleanup  立即按保留期淘汰一次；body { all: true } = 全部清空
 *
 * 为什么单独一个路由而不是塞进 /api/stats：
 *   stats 是照片墙高频轮询的接口（每几秒一次），统计缓存要 readdir + 逐张 stat，
 *   放在那里等于让每个前端都替服务器做一次全目录扫描。这里只给设置页按需拉。
 *
 * 为什么清理要和「删除照片」同一套互斥：
 *   清理会删掉 `thumbs/detail/<id>.webp`，而正在显示的详情页可能刚好在等这张图；
 *   扫描/导入/迁移在跑时也都在动同一批缓存与库。共用 assertIdle 比另发明一套
 *   免冲突口径更可靠 —— 它已经是「会写盘、会写库的功能互斥」的唯一出口。
 *
 * 保留期从哪来：`libraries.detail_cache_days`（按库，前端在库卡片里改）。
 *   这里不再读 `config.detailCacheDays`，那个环境变量只管新建库的初始值。
 */
import type { FastifyInstance } from 'fastify'
import { getCurrentLibrary } from '../context.js'
import { cleanupDetailCache, detailCacheStats } from '../pipeline/detailCache.js'
import { busyLibraryName } from './libraries.js'
import { assertIdle } from '../core/jobs.js'

export async function registerThumbCacheRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/thumb-cache/detail', async (_req, reply) => {
    // 统计随库走（cacheDir 是当前激活库的），所以不能被任何缓存层复用
    reply.header('Cache-Control', 'no-store')
    const stats = detailCacheStats()
    return reply.send({ ...stats, libraryId: getCurrentLibrary()?.id ?? null })
  })

  app.post('/api/thumb-cache/detail/cleanup', async (req, reply) => {
    const busy = assertIdle('delete-asset', { nameOf: busyLibraryName })
    if (busy) return reply.code(409).send({ error: busy })

    const body = (req.body ?? {}) as { all?: boolean }

    /**
     * 全部清空：只给「永不自动清理」档位用（那时按保留期删没有对象）。
     *
     * 语义上把保留期传 0 天就等于「比今天早的都删」，但 cleanupDetailCache 把 0
     * 定义为「不做事」（防止配置手误一次清光），所以这里显式传 1 天而不是 0 ——
     * 1 天的窗口意味着「今天打开过的还留着」，刚看过的图不会被顺手删掉。
     * 想真正清光的人下次再点一次即可。
     */
    if (body.all === true) {
      const result = cleanupDetailCache({ retainDays: 1 })
      const stats = detailCacheStats()
      return reply.send({ ...result, all: true, after: stats })
    }

    const stats0 = detailCacheStats()
    if (stats0.retainDays <= 0) {
      return reply.code(400).send({
        error: '该库设置为「永不自动清理」，按保留期清理没有对象；如确需清空请用「全部清理」',
      })
    }
    const result = cleanupDetailCache()
    const stats = detailCacheStats()
    return reply.send({ ...result, all: false, after: stats })
  })
}
