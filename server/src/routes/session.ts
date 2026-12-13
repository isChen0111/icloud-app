/**
 * 应用账号会话路由（阶段 4-C 第 1 项）
 *
 * 与 `routes/auth.ts` 的区别必须一眼看清：
 *   - `routes/auth.ts`  = **iCloud 账号**登录（icloudpd 要 Apple ID）
 *   - 本文件            = **应用账号**登录（谁在用这个相册应用）
 * 两者名字都叫 auth 会让后来的人改错文件，所以这里叫 session。
 *
 * 为什么现在才补：阶段 3.5 只做了数据层（users / sessions / 作用域钩子），
 * 本机回环自动签发 owner 会话，所以「在装应用的这台电脑上」一直能用。
 * 但局域网里的手机打开是 401——没有任何登录入口，也没有一个接口能告诉前端
 * 「你是未登录，去登录」而不是「后端坏了」。这四个接口补的就是这个缺口。
 *
 * 安全口径：
 *   ① 登录失败一律「用户名或口令不正确」，不区分「没这个人」和「口令错」
 *      （区分等于给了一个用户名枚举器）
 *   ② 未设口令的账号**不能**远程登录：`password_hash IS NULL` 的语义是
 *      「尚未设置」，不是「空口令」，verify 对它恒 false（见 core/registry/users.ts）
 *   ③ 设备列表回的是 token 的 sha256，不是明文 token。拿它无法冒充任何设备
 *      （256 位随机 token 的摘要不可逆），但它是 sessions 表的主键，
 *      踢下线只能靠它——表里没有自增 id，加一列要动 schema，收益不值当。
 */
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z, type ZodTypeProvider } from '../core/validation.js'
import { sendError } from '../core/errors.js'
import { currentUserOf, clearSession, issueSessionFor } from '../http/session.js'
import {
  countPasswordUsers,
  findUserByName,
  toPublicUser,
  touchLogin,
  verifyPassword,
} from '../core/registry/users.js'
import { listUserSessions, revokeSessionByHash, type SessionRow } from '../core/registry/sessions.js'
import { isLocalRequest } from '../utils/net.js'

const loginBody = z.object({
  username: z.string({ message: '请输入用户名' }).trim().min(1, '请输入用户名').max(64, '用户名过长'),
  // 口令不 trim：空格是有效字符（与 iCloud 认证路由同一口径）
  password: z.string({ message: '请输入口令' }).min(1, '请输入口令'),
})

const revokeBody = z.object({
  key: z.string({ message: '缺少设备标识' }).min(1, '缺少设备标识').max(128, '设备标识不合法'),
})

/** 设备列表里的一项（前端「设备列表」直接渲染它） */
export interface DeviceView {
  /** token 的 sha256：只能用来踢下线，不能用来登录 */
  key: string
  /** 是不是发起这次请求的那台设备 */
  current: boolean
  createdAt: string
  lastSeenAt: string
  expiresAt: string
  /** 浏览器 UA，前端自己截短显示；本轮不做「设备名」猜测 */
  userAgent: string | null
}

export function devicesOf(userId: number, currentKey: string | null): DeviceView[] {
  return listUserSessions(userId).map((row: SessionRow) => ({
    key: row.token_hash,
    current: currentKey !== null && row.token_hash === currentKey,
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
    expiresAt: row.expires_at,
    userAgent: row.user_agent,
  }))
}

/**
 * 踢掉某个用户的一条会话。
 *
 * 必须带 `userId` 校验归属：`key` 来自请求体，是客户端可控参数。
 * 只按 key 删等于「知道别人的会话摘要就能踢别人的线」——虽然摘要拿不到，
 * 但凡是客户端可控的东西都不能直接当条件用（与 `/api/video/:id` 鉴权同一条原则）。
 *
 * @returns 是否真的删掉了一条（false = 这个 key 不属于该用户，或已经不存在）
 */
export function revokeDeviceOf(userId: number, key: string): boolean {
  const owned = listUserSessions(userId).some((row) => row.token_hash === key)
  if (!owned) return false
  revokeSessionByHash(key)
  return true
}

/** 会话接口自身的鉴权：401 文案统一，前端据此切到登录页 */
function requireUser(request: FastifyRequest) {
  const user = currentUserOf(request)
  if (!user) return null
  return user
}

export async function registerSessionRoutes(app: FastifyInstance): Promise<void> {
  const typed = app.withTypeProvider<ZodTypeProvider>()

  /**
   * 我是谁。
   *
   * 必须**不需要登录**就能调：前端启动第一件事就是问这个。
   * 未登录时 `user: null` 是正常响应（200），不是 401——前端要据此显示登录页，
   * 而不是把「没登录」渲染成一个红色错误条。
   */
  typed.get('/api/session', async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    const user = currentUserOf(request)
    const local = isLocalRequest(request)
    return {
      user: user ? toPublicUser(user) : null,
      /** 请求来自本机回环（会被自动签发会话，永远不会是未登录） */
      local,
      /**
       * 有口令的账号数。0 表示这个家里还没人能远程登录，
       * 登录页要显示「请在电脑上的设置里设置口令」而不是让人反复试口令。
       */
      passwordAccounts: countPasswordUsers(),
    }
  })

  typed.post('/api/session/login', { schema: { body: loginBody } }, async (request, reply) => {
    const { username, password } = request.body
    const user = findUserByName(username)
    // 文案不区分「没这个人」与「口令错」：区分就是用户名枚举器
    if (!user) return sendError(reply, 401, '用户名或口令不正确', 'LOGIN_FAILED')
    if (user.password_hash === null) {
      return sendError(
        reply,
        403,
        '这个账号还没有设置口令，只能在运行本应用的电脑上使用。请先在电脑上的「管理」里给它设置口令。',
        'PASSWORD_NOT_SET',
      )
    }
    const ok = await verifyPassword(user, password)
    if (!ok) return sendError(reply, 401, '用户名或口令不正确', 'LOGIN_FAILED')

    issueSessionFor(reply, user.id, request.headers['user-agent'])
    touchLogin(user.id)
    return { user: toPublicUser(user) }
  })

  typed.post('/api/session/logout', async (request, reply) => {
    clearSession(request, reply)
    // 登出永远成功：本来就没登录也算「现在没登录」，不是错误
    return { ok: true }
  })

  typed.get('/api/session/devices', async (request, reply) => {
    const user = requireUser(request)
    if (!user) return sendError(reply, 401, '请先登录', 'UNAUTHENTICATED')
    reply.header('Cache-Control', 'no-store')
    return { devices: devicesOf(user.id, request.currentSessionHash) }
  })

  typed.post('/api/session/devices/revoke', { schema: { body: revokeBody } }, async (request, reply) => {
    const user = requireUser(request)
    if (!user) return sendError(reply, 401, '请先登录', 'UNAUTHENTICATED')
    if (!revokeDeviceOf(user.id, request.body.key)) {
      return sendError(reply, 404, '这个设备已经不在了，刷新看看', 'DEVICE_NOT_FOUND')
    }
    return { devices: devicesOf(user.id, request.currentSessionHash) }
  })
}
