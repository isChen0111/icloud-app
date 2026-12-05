/**
 * 运行环境能力位
 *
 * GET /api/env → { localAccess: boolean }
 *
 * 前端用它决定「本机迁移」这一栏要不要摆出来：远程访问时入口置灰、默认落到上传。
 * 这只是提前告知，**不是安全边界**——真正的拦截在
 * `POST /api/libraries/:id/import/scan`（非回环直接 403），接口可以被脚本直接调用。
 */
import type { FastifyInstance } from 'fastify'
import { isLocalRequest } from '../utils/net.js'

export async function registerEnvRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/env', async (request, reply) => {
    // 同一个 URL 对不同来源答案不同，任何缓存层复用都会把「本机」发给远程设备
    reply.header('Cache-Control', 'no-store')
    return reply.send({ localAccess: isLocalRequest(request) })
  })
}
