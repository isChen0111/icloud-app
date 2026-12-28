/**
 * 照片库同步路由（全量拉取 / 增量同步）
 *
 * POST   /api/library/:id/sync {kind:'full'|'inc'} ：启动同步任务
 * GET    /api/library/:id/sync                     ：任务状态（前端轮询）
 * DELETE /api/library/:id/sync                     ：取消任务
 *
 * 多库运行时（2026-12-17 改造）：按库独立执行，同库互斥、跨库互不影响。
 */
import type { FastifyInstance } from 'fastify'
import { getLibraryById } from '../db/libraries.js'
import { startSync, cancelSync } from '../icloudpd/sync.js'
import { publicSyncState, syncState } from '../icloudpd/state.js'
import { isAuthBusyForLibrary } from '../icloudpd/auth.js'
import { assertCanStart } from '../core/jobs.js'

/** 状态对外形态（不含 pid 等内部字段） */
function publicState(state: Parameters<typeof publicSyncState>[0]) {
  return publicSyncState(state)
}

export async function registerSyncRoutes(app: FastifyInstance): Promise<void> {
  app.post('/api/library/:id/sync', async (request, reply) => {
    const id = Number((request.params as { id: string }).id)
    const body = request.body as { kind?: string } | null
    const kind = body?.kind === 'inc' ? 'inc' : 'full'
    if (!Number.isInteger(id) || id <= 0) return reply.code(400).send({ error: 'invalid id' })

    const lib = getLibraryById(id)
    if (!lib) return reply.code(404).send({ error: '库不存在' })

    // 同库导入 / 同步自己 / 云端对齐 / 登录态互斥统一由 core/jobs.ts 守卫；
    // 其他库的任务不影响本库，领域层仍会原子抢占同库操作租约兜底。
    const busy = assertCanStart('sync', { authBusy: isAuthBusyForLibrary(lib.id) })
    if (busy) return reply.code(409).send({ error: busy })

    const result = startSync(lib, kind)
    if (!result.ok) return reply.code(409).send({ error: result.message })
    return reply.send({ ok: true, sync: publicState(syncState) })
  })

  app.get('/api/library/:id/sync', async (request, reply) => {
    const id = Number((request.params as { id: string }).id)
    if (!Number.isInteger(id) || id <= 0) return reply.code(400).send({ error: 'invalid id' })
    return reply.send({ sync: publicState(syncState) })
  })

  app.delete('/api/library/:id/sync', async (_request, reply) => {
    cancelSync()
    return reply.send({ ok: true, sync: publicState(syncState) })
  })
}
