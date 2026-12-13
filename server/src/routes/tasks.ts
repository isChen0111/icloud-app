/**
 * 任务总线上的「动作」接口（阶段 3-9）
 *
 * POST /api/tasks/cancel-all → 一键叫停所有能停的后台任务
 *
 * 只做转发，判定全在 `core/cancelAll.ts`（那里能单测，不必起 HTTP）。
 * 永远 200：即使一个都没停（本来就没任务在跑）也是正常结果，
 * 前端按钮可以安全地连点，不需要区分「没东西可停」和「停失败」。
 */
import type { FastifyInstance } from 'fastify'
import { cancelAll } from '../core/cancelAll.js'

export async function registerTaskRoutes(app: FastifyInstance): Promise<void> {
  app.post('/api/tasks/cancel-all', async (_request, reply) => {
    // 结果与「刚才那一瞬」有关，任何缓存复用都会让前端以为任务停了
    reply.header('Cache-Control', 'no-store')
    return reply.send(cancelAll())
  })
}
