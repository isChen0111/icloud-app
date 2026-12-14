/**
 * 请求身份：cookie → 会话 → 用户（阶段 3.5-A 第 5 项）
 *
 * 本文件现在只解决一件事：**这次请求是谁**。权限（谁能写哪个库）在阶段 3.5-B 的
 * `http/library-scope.ts` 里做，两者分开是因为「认人」与「放行」的失败方式不同：
 * 认错人必须回 401，放错行是数据事故。
 *
 * 本机回环自动签发 owner 会话（**不豁免权限判断**）：
 *   这台机器就是主人的机器，打开浏览器就该能看见自己的照片库——要求他先在网页上登录，
 *   等于把「局域网安全」的代价强加给唯一一个不需要它的人。
 *   但自动签发只解决「你是谁」，接下来每个请求仍照常走权限矩阵：B 组以后，回环身份
 *   若指向一个只读成员，它照样只能读。这一条刻意写在这里——「本机 = 免检」是将来最
 *   容易图省事的地方，也是这个功能最危险的退化。
 *
 * 为什么 cookie 里是明文 token 而库里是哈希：见 `core/registry/sessions.ts` 文件头。
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import cookie from '@fastify/cookie'
import { isLocalRequest } from '../utils/net.js'
import { createLogger } from '../core/logger.js'
import { findSuper, type UserRow } from '../core/registry/users.js'
import {
  SESSION_COOKIE,
  hashToken,
  issueSession,
  resolveSession,
  revokeSessionByHash,
  touchSession,
} from '../core/registry/sessions.js'

const log = createLogger('auth')

declare module 'fastify' {
  interface FastifyRequest {
    /** 本次请求的身份；null = 未登录（B 组起，写操作遇到 null 一律 401） */
    currentUser: UserRow | null
    /** 当前会话的哈希（登出用；自动签发的会话也有） */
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

/** 签发并写入 cookie（登录成功与本机自动登录共用） */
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

    // cookie 存在但不能用（过期 / 被踢 / 用户已删）→ 清掉，别让前端一直带着一个死 token
    if (token) reply.clearCookie(SESSION_COOKIE, { path: '/' })

    // 本机回环：自动以 owner 身份签发（只解决「你是谁」，不豁免权限）
    if (isLocalRequest(request)) {
      const superUser = findSuper()
      if (superUser) {
        const issued = issueSessionFor(reply, superUser.id, request.headers['user-agent'])
        request.currentUser = superUser
        request.currentSessionHash = hashToken(issued.token)
        log.info(`[auth] 本机回环自动签发会话：${superUser.username}`)
        return
      }
    }

    request.currentUser = null
    request.currentSessionHash = null
  })
}

/** 路由里取用户的简写（B 组的 scope 解析也走它，语义不变） */
export function currentUserOf(request: FastifyRequest): UserRow | null {
  return request.currentUser
}

export { SESSION_COOKIE }
