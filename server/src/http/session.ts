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
 *   超管忘了密码都发现不了。首次启动必须先在设置页创建管理员并设置密码，
 *   完成后所有设备一视同仁：cookie 有效就是登录状态，没有就去登录页。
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
 * 不需要登录就能访问的 API 前缀。
 *
 * 只有会话自己的动作：问「我是谁」、登录、登出、全新安装的首次设置。
 * 改密码（`/api/session/password`）**不在此列**——它必须要求已登录，
 * 所以下面用精确匹配而不是整体前缀放行。
 *
 * 为什么不做成「白名单 + 其余全拒」还要留一个函数：首次设置接口只在空白安装时
 * 开放，具体的一次性检查在 handler 内完成。
 */
function isAuthExempt(method: string, pathOnly: string): boolean {
  if (pathOnly === '/api/session') return true // GET 问身份
  if (method === 'POST' && pathOnly === '/api/session/login') return true
  if (method === 'POST' && pathOnly === '/api/session/logout') return true
  if (method === 'POST' && pathOnly === '/api/session/setup') return true
  return false
}

/**
 * 注册 cookie 插件 + 身份解析钩子 + **登录守卫**。
 *
 * 顺序要求：必须在所有业务路由注册**之前**调用（`onRequest` 钩子只作用于其后注册的路由）。
 *
 * 登录守卫是 2026-12-14「去本机化」重构后补上的：以前本机回环会自动签发会话，
 * 于是「未登录」这个状态在本机上根本不存在，谁也没注意到业务路由**没有一道统一的
 * 身份闸**——`GET /api/assets` 在未登录时照样 200 并且吐出真实照片（实测确认过）。
 * 移除回环后这个洞就露出来了：局域网里任何人打开地址、不登录，就能翻完所有照片。
 *
 * 所以这里的口径是：**除了会话自己的三个动作，`/api/*` 一律要求已登录**。
 * 不做「按路由挑」——那种写法要逐个文件记得加，漏一条就是一次匿名读取。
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

  /**
   * 身份闸。排在身份解析**之后**（同一插件内顺序即执行顺序），业务路由**之前**。
   *
   * 只覆盖 `/api/`：静态资源（web/dist）不经过这里，登录页本身要能打开。
   */
  app.addHook('onRequest', async (request, reply) => {
    const pathOnly = request.url.split('?')[0]!
    if (!pathOnly.startsWith('/api/')) return
    // 预检请求不带 cookie（浏览器从不给 OPTIONS 带凭据），拦它等于让所有跨源调用
    // 在预检阶段就死掉。真正的放行判定在后面那条实际请求上，预检放行不会漏任何东西。
    if (request.method === 'OPTIONS') return
    if (isAuthExempt(request.method.toUpperCase(), pathOnly)) return
    if (request.currentUser) return

    // 401 + UNAUTHENTICATED：前端 http 层据此触发「回登录页」，与「被踢下线」同一个分支
    return reply.code(401).send({ error: '请先登录', code: 'UNAUTHENTICATED' })
  })
}

/** 路由里取用户的简写（scope 解析也走它，语义不变） */
export function currentUserOf(request: FastifyRequest): UserRow | null {
  return request.currentUser
}

/**
 * 超管守卫：`is_super = 1`，其余一律 403。
 *
 * 为什么只有这一条判据、不看「是不是本机回环」：回环可被同局域网的任何转发伪造
 * （见 `用户系统-去本机化` 方案 D-4 的反面），身份是唯一可靠的凭据。
 *
 * @param action 403 文案里的动词（「管理账号」「转移照片库」），让拒绝说清是哪件事
 */
export function requireSuper(
  request: FastifyRequest,
  action = '管理账号',
):
  | { error: { status: 401 | 403; message: string; code: string }; user?: undefined }
  | { user: UserRow; error?: undefined } {
  const user = currentUserOf(request)
  // 走到这里必然是登录过的（`registerSession` 的身份闸先拦），留这行是兜底：
  // 哪天守卫被挪到闸之前，也不该把「没身份」当成「是超管」。
  if (!user) return { error: { status: 401, message: '请先登录', code: 'UNAUTHENTICATED' } }
  if (user.is_super !== 1) {
    return { error: { status: 403, message: `只有超级管理员可以${action}`, code: 'FORBIDDEN' } }
  }
  return { user }
}

export { SESSION_COOKIE }
