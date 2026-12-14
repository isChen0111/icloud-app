/**
 * 请求身份：cookie → 会话 → 用户（阶段 3.5-A 第 5 项，S2 收窄回环自动签发）
 *
 * 本文件现在只解决一件事：**这次请求是谁**。权限（谁能写哪个库）在阶段 3.5-B 的
 * `http/library-scope.ts` 里做，两者分开是因为「认人」与「放行」的失败方式不同：
 * 认错人必须回 401，放错行是数据事故。
 *
 * 本机回环自动签发**只在引导期**（超管还没设口令）生效：
 *   那时没有任何人可以登录，不自动签发就没有人能调 `POST /api/session/setup`，
 *   应用会在首启时锁死自己。
 *   设完口令之后回环不再自动签发——否则「口令」在本机上永远不被验证，
 *   超管忘口令也无从发现（本机照样能进），整个口令机制等于只对别人生效。
 *   本机此后靠 30 天 cookie：日常使用没有额外成本，清掉 cookie 才需要输一次。
 *
 * 自动签发从不豁免权限判断：接下来每个请求仍照常走权限矩阵。
 *
 * 为什么 cookie 里是明文 token 而库里是哈希：见 `core/registry/sessions.ts` 文件头。
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import cookie from '@fastify/cookie'
import { isLocalRequest } from '../utils/net.js'
import { createLogger } from '../core/logger.js'
import { findSuper, type UserRow } from '../core/registry/users.js'
import { isSetupRequired } from '../core/registry/bootstrap.js'
import {
  SESSION_COOKIE,
  hashToken,
  issueSession,
  resolveSession,
  revokeSessionByHash,
  touchSession,
} from '../core/registry/sessions.js'

const log = createLogger('auth')

/**
 * 引导期里放行的接口。分两类，理由不同：
 *
 *  - `GET /api/session`：前端启动第一件事就是问它，必须能答「现在是什么状态」——
 *    别的设备要靠这个响应知道「不是口令错，是主机还没设口令」。其余 `/api/*` 一律
 *    回 `SETUP_REQUIRED`：让它们看到一片 401（像是「要登录」）会把用户送去一个
 *    注定失败的登录表单。
 *  - `POST /api/session/setup`：放行到路由，由它自己判「是不是本机」（`SETUP_LOCAL_ONLY`）。
 *    在这里拦也能挡住，但两层都判才是真的纵深防御；而且它只需要回答「这台是不是主机」，
 *    不碰用户名，放行不会多出枚举面。
 *    `login` **故意不在**白名单：引导期放它进来会多一个用户名枚举面——
 *    未设口令的号回 `PASSWORD_NOT_SET`、不存在的号回 `LOGIN_FAILED`，差别一读就出来。
 *
 * 只拦 `/api/`：静态资源放行，否则别的设备连这个提示页都打不开。
 */
const SETUP_WHITELIST = new Set(['/api/session', '/api/session/setup'])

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

    // cookie 存在但不能用（过期 / 被挤下线 / 用户已删）→ 清掉，别让前端一直带着死 token
    if (token) reply.clearCookie(SESSION_COOKIE, { path: '/' })

    const setupRequired = isSetupRequired()

    // 引导期 + 非本机：直接说清「还没设口令」，别让人对着登录表单试
    if (setupRequired && !isLocalRequest(request)) {
      const path = request.url.split('?')[0] ?? ''
      if (path.startsWith('/api/') && !SETUP_WHITELIST.has(path)) {
        return reply.code(403).send({
          error: '这台设备还不是主机。请先在运行本应用的电脑上打开并完成首次设置。',
          code: 'SETUP_REQUIRED',
        })
      }
      request.currentUser = null
      request.currentSessionHash = null
      return
    }

    // 引导期内只有本机需要「免登录」：不自动签发就没人能设口令，应用会在首启锁死自己
    if (setupRequired && isLocalRequest(request)) {
      const superUser = findSuper()
      if (superUser) {
        const issued = issueSessionFor(reply, superUser.id, request.headers['user-agent'])
        request.currentUser = superUser
        request.currentSessionHash = hashToken(issued.token)
        log.info(`[auth] 引导期：本机回环自动签发会话：${superUser.username}`)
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
