/**
 * 审计钩子（阶段 3.5-B 第 5 项）
 *
 * 挂在 `onResponse`：只有响应真的发出去了，才说明这次写「发生过」。
 * 在 handler 里记会漏——handler 中途 `return reply.code(403)` 的那些分支
 * 恰恰是最该留下痕迹的（越权尝试），而它们不会走到 handler 末尾。
 *
 * 覆盖面来自 `resolveWriteRule`：与写权限拦截用的是同一张规则表。
 * 共用一份判断，才不会出现「拦下来的那条没记审计」——
 * 被拒绝的写操作往往比成功的更值得看。
 */
import type { FastifyInstance } from 'fastify'
import { recordAudit } from '../core/audit.js'
import { resolveWriteRule } from './library-scope.js'

export async function registerAuditLog(app: FastifyInstance): Promise<void> {
  app.addHook('onResponse', async (request, reply) => {
    const rule = resolveWriteRule(request.method, request.url)
    if (!rule) return

    const scope = request.libraryScope
    const user = request.currentUser
    recordAudit({
      userId: user?.id ?? null,
      username: user?.username ?? null,
      // 库快照取自本次请求解析出的作用域；豁免请求（登录/建库）可能没有库
      libraryId: scope?.library.id ?? null,
      libraryName: scope?.library.name ?? null,
      action: rule.action,
      method: request.method.toUpperCase(),
      // 只记路径，不记查询串：`?lib=` 之类的参数对审计没有价值，
      // 而上传接口的查询串里可能带用户填的目录名
      path: request.url.split('?')[0]!,
      status: reply.statusCode,
      ip: request.ip ?? null,
    })
  })
}
