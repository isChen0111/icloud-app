/**
 * 请求身份：cookie → 会话 → 用户
 *
 * 本文件只解决一件事：**这次请求是谁**。权限（谁能写哪个库）在 `http/library-scope.ts`
 * 里做，两者分开是因为「认人」与「放行」的失败方式不同：认错人必须回 401，
 * 放错行是数据事故。
 *
 * 没有「本机免登录」（2026-12-14 起，推翻旧 D-4）：
 *   这是 web 应用，浏览器不区分「主机」与「别的设备」——局域网里打开同一个地址，
 *   拿到的就是同一个页面。以前给回环自动签发会话，等于本机上密码永远不被验证，
 *   超管忘了密码都发现不了，而那套机制唯一的作用是让首启「不用输密码」，
 *   代价是引入「引导期」这一整套状态。现在首启就有密码（配置写入），
 *   所有设备一视同仁：cookie 有效就是登录状态，没有就去登录页。
 *
 * 为什么 cookie 里是明文 token 而库里是哈希：见 `core/registry/sessions.ts` 文件头。
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import cookie from '@fastify/cookie'
import {
  SESSION_COOKIE,
  issueSession,
  resolveSession,
  revokeSessionByHash,
  touchSession,
} from '../core/registry/sessions.js'
import type { UserRow } from '../core/registry/users.js'

declare module 'fastify' {
  interface FastifyRequest {
    /** 本次请求的身份；null = 未登录（写操作遇到 null 一律 401） */
    currentUser: UserRow | null
    /** 当前会话的哈希（登出/接管判断用） */
    currentSessionHash: string | null
  }
}

/** 写 cookie 的统一参数。HttpOnly：前端脚本读不到 token，XSS 也偷不走会话 */
function cookieOptions(expiresAt: Date) {
  return {
    path: '/',
    httpOnly: true,
    // Lax 而不是 Strict：从别的站点点链接过来（微信里点开）仍能带上会话，
    // 而跨站 POST 不会带——本项目所有写操作都是 POST/PATCH/DELETE，够用
    sameSite: 'lax' as const,
    // 局域网是 http，secure 会让 cookie 直接不生效；将来上 https 再按需开
    secure: false,
    expires: expiresAt,
  }
}

/** 签发并写入 cookie（登录成功用） */
export function issueSessionFor(
  reply: FastifyReply,
  userId: number,
  userAgent?: string | null,
): { token: string; expiresAt: Date } {
  const issued = issueSession(userId, userAgent ?? null)
  reply.setCookie(SESSION_COOKIE, issued.token, cookieOptions(issued.expiresAt))
  return issued
}

/** 登出：作废当前会话并清 cookie */
export function clearSession(request: FastifyRequest, reply: FastifyReply): void {
  if (request.currentSessionHash) revokeSessionByHash(request.currentSessionHash)
  reply.clearCookie(SESSION_COOKIE, { path: '/' })
  request.currentUser = null
  request.currentSessionHash = null
}

/**
 * 注册 cookie 插件 + 身份解析钩子。
 *
 * 顺序要求：必须在所有业务路由注册**之前**调用（`onRequest` 钩子只作用于其后注册的路由）。
 */
export async function registerSession(app: FastifyInstance): Promise<void> {
  await app.register(cookie)
  app.decorateRequest('currentUser', null)
  app.decorateRequest('currentSessionHash', null)

  app.addHook('onRequest', async (request, reply) => {
    const token = request.cookies?.[SESSION_COOKIE]
    const resolved = resolveSession(token)
    if (resolved) {
      request.currentUser = resolved.user
      request.currentSessionHash = resolved.session.token_hash
      touchSession(resolved.session.token_hash, resolved.session.last_seen_at)
      return
    }

    // cookie 存在但不能用（过期 / 被别的设备接管 / 用户已删）→ 清掉，别让前端一直带着死 token
    if (token) reply.clearCookie(SESSION_COOKIE, { path: '/' })

    request.currentUser = null
    request.currentSessionHash = null
  })
}

/** 路由里取用户的简写（scope 解析也走它，语义不变） */
export function currentUserOf(request: FastifyRequest): UserRow | null {
  return request.currentUser
}

export { SESSION_COOKIE }
