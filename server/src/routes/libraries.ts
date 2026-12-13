/**
 * 照片库路由（P0 单活跃库模型）
 *
 * GET   /api/libraries            ：库列表（account 打码，不泄露完整邮箱）
 * POST  /api/libraries {name}     ：新建库并激活（首次引导「设置库名」步骤）
 * PATCH /api/libraries/:id/active ：切换激活库（热切换：停 watcher → 清队列 → 关 DB
 *                                   → 覆写 config → 重开 DB → 重扫 → 启 watcher）
 *
 * 热切换保证（对应架构文档 §3.2.2）：
 *   1. 同步任务在跑/在等重试时拒绝切换（409），避免 icloudpd 进程写错库目录；
 *   2. 缩略图队列清空 + 进度复位，旧库任务不会串到新库；
 *   3. 现有路由持有 getDb() 代理，切库后自动指向新库连接，零改动。
 */
import type { FastifyInstance } from 'fastify'
import { positiveIdParams, z, type ZodTypeProvider } from '../core/validation.js'
import { sendError } from '../core/errors.js'
import { createLogger } from '../core/logger.js'
import {
  listLibraries,
  getLibraryById,
  createLibrary,
  findLibraryByName,
  setActiveLibrary,
  updateLibraryConfig,
  type LibraryRow,
} from '../db/libraries.js'
import { getCurrentLibrary } from '../context.js'
import fs from 'node:fs'
import path from 'node:path'
import { countAssetsCached, countCacheToken } from '../libraries/counts.js'
import { createLibraryBody, libraryConfigBody } from '../libraries/schemas.js'
import { switchToLibrary } from '../libraries/switchFlow.js'
import { deleteLibraryFlow } from '../libraries/deleteFlow.js'
import { assertIdle } from '../core/jobs.js'

const log = createLogger('libraries')

function toPublic(row: LibraryRow) {
  return {
    id: row.id,
    name: row.name,
    account: row.account,
    authStatus: row.auth_status,
    lastSyncAt: row.last_sync_at,
    createdAt: row.created_at,
    active: row.active === 1,
    libraryRoot: row.library_root,
    cacheDir: row.cache_dir,
    cookieDir: row.cookie_dir,
    untilFound: row.until_found,
    recentLimit: row.recent_limit,
    detailCacheDays: row.detail_cache_days,
  }
}

/**
 * 库名解析器：`null` 表示「当前激活库」。
 *
 * 让路由注入而不是守卫自己查库：守卫要能纯函数单测（不碰 DB、不依赖真实 cache），
 * 一旦它自己去读 meta.db，测试就会读到你本机的库名，文案断言立刻碎掉。
 */
export type LibraryNameOf = (id: number | null) => string | null

/** 生产环境用的解析器：按 id 查库名，id 为 null 取当前激活库 */
export function busyLibraryName(id: number | null): string | null {
  const lib = id != null ? getLibraryById(id) : getCurrentLibrary()
  return lib?.name ?? null
}

// 忙碌守卫（15 个分支的矩阵）已迁到 core/jobs.ts 的 assertIdle()（阶段 3-2）：
// 它和顶栏的 activeJob() 是同一组判定，分成两处写迟早会说岔。

export async function registerLibraryRoutes(app: FastifyInstance): Promise<void> {
  const typed = app.withTypeProvider<ZodTypeProvider>()

  app.get('/api/libraries', async () => {
    const current = getCurrentLibrary()
    // token 在循环外算一次：同一次响应里所有库共享同一份状态快照，口径一致
    const token = countCacheToken()
    return {
      libraries: listLibraries().map((l) => ({
        ...toPublic(l),
        ...countAssetsCached(path.join(l.cache_dir, 'library.db'), token),
      })),
      activeId: current?.id ?? null,
    }
  })

  typed.post('/api/libraries', { schema: { body: createLibraryBody } }, async (request, reply) => {
    const name = request.body.name ?? ''
    // 阶段 3.5-A：库名从「全局唯一」改为「每用户唯一」，所以重名判断也收窄到本用户名下。
    // 归属用户取本次请求的身份（本机回环已被自动签成 owner）；拿不到身份时按无主处理，
    // 下次启动会被 adoptOrphanLibraries 认领——不在这里抛错，否则首启竞态下建不了库。
    const ownerUserId = request.currentUser?.id ?? null
    const existing = findLibraryByName(name, ownerUserId)
    if (existing) return sendError(reply, 409, '库名已存在', 'LIB_NAME_TAKEN')

    // P2-7：首次建库（当前无库）会触发激活切换（停 watcher/清队列/关 DB），
    // 与切库/删库同等需要过守卫，保持「写操作都过 guard」的一致契约。
    const willActivate = listLibraries().length === 0
    if (willActivate) {
      const busy = assertIdle('switch', { nameOf: busyLibraryName })
      if (busy) return reply.code(409).send({ error: busy })
    }

    const lib = createLibrary(name, ownerUserId)
    // 仅首次建库（无任何库、createLibrary 内部会激活）需要切换上下文启动扫描；
    // 已有激活库时新建库不激活、不切换——主页面/下拉/设置中心的当前库保持不变
    if (lib.active === 1) {
      switchToLibrary(lib.id)
    }
    return reply.code(201).send({
      ok: true,
      library: toPublic(getLibraryById(lib.id)!),
      note: lib.active === 1 ? '已创建并激活；照片墙已切换，浏览器将刷新' : '已创建；当前照片库保持不变',
    })
  })

  typed.patch('/api/libraries/:id/active', { schema: { params: positiveIdParams } }, async (request, reply) => {
    const { id } = request.params
    const target = getLibraryById(id)
    if (!target) return reply.code(404).send({ error: '库不存在' })
    if (target.active === 1) return reply.send({ ok: true, activeId: id, unchanged: true })

    const busy = assertIdle('switch', { nameOf: busyLibraryName })
    if (busy) return reply.code(409).send({ error: busy })
    switchToLibrary(id)
    return reply.send({ ok: true, activeId: id })
  })

  /**
   * 更新单库同步参数：untilFound（增量：连续 N 个已存在则停，默认 20）
   *                       recentLimit（下载限量，0=全量不限，默认 0）
   * 环境变量 ICLOUDPD_RECENT 已废弃并移除（config.ts 不再读取），下载限量按库在此配置。
   */
  typed.patch(
    '/api/libraries/:id/config',
    { schema: { params: positiveIdParams, body: libraryConfigBody } },
    async (request, reply) => {
      const { id } = request.params
      const target = getLibraryById(id)
      if (!target) return reply.code(404).send({ error: '库不存在' })
      const body = request.body
      updateLibraryConfig(id, {
        untilFound: body.untilFound,
        recentLimit: body.recentLimit,
        detailCacheDays: body.detailCacheDays,
      })
      const updated = getLibraryById(id)!
      return reply.send({
        ok: true,
        config: {
          untilFound: updated.until_found,
          recentLimit: updated.recent_limit,
          detailCacheDays: updated.detail_cache_days,
        },
      })
    },
  )

  /**
   * 删除照片库（仅本地：注册 + 缓存；勾选时连同本地已下载照片副本一起删。云端 iCloud 不受影响）
   *
   * 删除范围说明（安全边界，用户确认弹窗同文案）：
   *   - 永远删除：meta.db 库注册 + server/cache/lib<id>（缩略图/library.db/stats/cookies 会话）
   *   - 可选删除（removePhotos=true）：PhotoLib/lib<id> 本地照片副本；云端原片不动
   *   - 绝不调用 icloudpd 删除类命令
   *
   * 约束：
   *   - 同步任务执行中 → 409（防止删到正在写入的目录）
   *   - 删除当前激活库 → 自动切到剩余库（id 最小）；删最后一个 → 回到无库状态（前端整页刷新走首次引导）
   */
  typed.delete('/api/libraries/:id', { schema: { params: positiveIdParams } }, async (request, reply) => {
    const { id } = request.params
    const lib = getLibraryById(id)
    if (!lib) return reply.code(404).send({ error: '库不存在' })

    const busy = assertIdle('delete', { nameOf: busyLibraryName })
    if (busy) return reply.code(409).send({ error: busy })

    const body = request.body as { removePhotos?: boolean } | null
    const result = await deleteLibraryFlow(lib, body?.removePhotos === true)
    return reply.code(result.status).send(result.body)
  })

}
