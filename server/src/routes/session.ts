/**
 * 应用账号会话路由（阶段 4-C 第 1 项，S2 改为「单会话 + 接管确认 + 首启设置」）
 *
 * 与 `routes/auth.ts` 的区别必须一眼看清：
 *   - `routes/auth.ts`  = **iCloud 账号**登录（icloudpd 要 Apple ID）
 *   - 本文件            = **应用账号**登录（谁在用这个相册应用）
 * 两者名字都叫 auth 会让后来的人改错文件，所以这里叫 session。
 *
 * 账号模型（2026-12 定稿）：
 *   一个部署只有**一个超管**（部分唯一索引兜底），其余是普通用户；一个用户**同一时刻
 *   只有一条会话**（`UNIQUE(user_id)`）。所以「设备列表 / 踢下线」这两组接口被删掉了——
 *   每台设备都登录着、可以互相踢的时代结束了，单会话下「踢下线」= 自己在别处登录。
 *
 * 安全口径：
 *   ① 登录失败一律「用户名或口令不正确」，不区分「没这个人」和「口令错」
 *      （区分等于给了一个用户名枚举器）
 *   ② 未设口令的账号**不能**远程登录：`password_hash IS NULL` 的语义是
 *      「尚未设置」，不是「空口令」，verify 对它恒 false（见 core/registry/users.ts）
 *   ③ 接管确认要放在**验口令之后**：先告诉对方「这个号正在另一台设备上用」，
 *      等于把「这个用户名存在且在线」白送出去。
 */
import type { FastifyInstance } from 'fastify'
import { z, type ZodTypeProvider } from '../core/validation.js'
import { AppError, ErrorCodes, sendError } from '../core/errors.js'
import { currentUserOf, clearSession, issueSessionFor } from '../http/session.js'
import {
  countPasswordUsers,
  findSuper,
  findUserByName,
  getUserById,
  setPassword,
  toPublicUser,
  touchLogin,
  validatePassword,
  verifyPassword,
} from '../core/registry/users.js'
import { activeSessionOf } from '../core/registry/sessions.js'
import { isSetupRequired } from '../core/registry/bootstrap.js'
import { isLocalRequest } from '../utils/net.js'

const loginBody = z.object({
  username: z.string({ message: '请输入用户名' }).trim().min(1, '请输入用户名').max(64, '用户名过长'),
  // 口令不 trim：空格是有效字符（与 iCloud 认证路由同一口径）
  password: z.string({ message: '请输入口令' }).min(1, '请输入口令'),
  /**
   * 接管已在别处的登录。
   *
   * 不传 = 发现有人在线时回 409 让用户确认；传 true = 直接把那台挤下去。
   * 做成两步而不是「静默踢掉」：这个应用的主场景是「客厅大屏常驻 + 手机随手看一眼」，
   * 静默踢会让大屏莫名其妙回到登录页，而用户根本没意识到是自己刚才在手机上登了录。
   */
  force: z.boolean().optional(),
})

const setupBody = z.object({
  password: z.string({ message: '请输入口令' }).min(1, '请输入口令').max(128, '口令不能超过 128 位'),
})

/**
 * 把 UA 折成一句人话（「iPhone · Safari」），只用于 409 的说明文案。
 *
 * 不做设备指纹、也不参与任何判断：猜错只是文案不准，猜到极致也不该变成鉴权依据。
 */
export function describeDevice(ua: string | null): string {
  if (!ua) return '另一台设备'
  const os = /iPhone|iPad|Android|Mac OS X|Windows|Linux/.exec(ua)?.[0] ?? ''
  const browser = /Edg\/|Chrome\/|Firefox\/|Safari\//.exec(ua)?.[0]?.replace('/', ' ') ?? ''
  const label = [os, browser].filter(Boolean).join(' · ')
  return label || '另一台设备'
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
      /** 请求来自本机回环 */
      local,
      /**
       * 还在引导期（超管没设口令）。前端据此决定：本机渲染「首次设置」页、
       * 别的设备渲染「去电脑上设置」而不是一个注定失败的登录表单。
       */
      needsSetup: isSetupRequired(),
      /**
       * 有口令的账号数。0 表示这个家里还没人能远程登录，
       * 登录页要显示「请在电脑上的设置里设置口令」而不是让人反复试口令。
       */
      passwordAccounts: countPasswordUsers(),
    }
  })

  typed.post('/api/session/login', { schema: { body: loginBody } }, async (request, reply) => {
    const { username, password, force } = request.body
    const user = findUserByName(username)
    // 文案不区分「没这个人」与「口令错」：区分就是用户名枚举器
    if (!user) return sendError(reply, 401, '用户名或口令不正确', 'LOGIN_FAILED')
    if (user.password_hash === null) {
      return sendError(
        reply,
        403,
        '这个账号还没有设置口令，只能在运行本应用的电脑上使用。请先在电脑上的「账号」里给它设置口令。',
        'PASSWORD_NOT_SET',
      )
    }
    const ok = await verifyPassword(user, password)
    if (!ok) return sendError(reply, 401, '用户名或口令不正确', 'LOGIN_FAILED')

    // 单会话：这个账号已经在别处登录，且不是这台设备自己 → 让用户确认要挤掉谁。
    // 比较 token_hash 而不是比 IP/UA：同一台设备刷新后带着自己的 cookie 再登录，
    // 不该被自己挡住。
    const active = activeSessionOf(user.id)
    if (active && active.token_hash !== request.currentSessionHash && force !== true) {
      const device = describeDevice(active.user_agent)
      throw new AppError(
        409,
        'SESSION_ACTIVE',
        `这个账号正在「${device}」上使用。继续登录会让那台设备退出登录。`,
        { device, lastSeenAt: active.last_seen_at },
      )
    }

    issueSessionFor(reply, user.id, request.headers['user-agent'])
    touchLogin(user.id)
    return { user: toPublicUser(user) }
  })

  /**
   * 首启设置口令（引导期的唯一出口）。
   *
   * 只接受本机回环：这是「唯一超管」这套模型里最关键的一道门。
   * 如果局域网里的任何设备都能调它，那么先打开页面的那个人就能设口令、
   * 从而把这个家唯一的超管账号据为己有——整套权限模型从这里开始就是假的。
   */
  typed.post('/api/session/setup', { schema: { body: setupBody } }, async (request, reply) => {
    if (!isLocalRequest(request)) {
      return sendError(reply, 403, '首次设置口令只能在运行本应用的这台电脑上完成。', 'SETUP_LOCAL_ONLY')
    }
    const superUser = findSuper()
    // bootstrapSuper 保证有超管；真没有说明库被改坏了，别静默建一个出来
    if (!superUser) {
      return sendError(reply, 500, '没有找到管理员账号，请重启应用后再试。', 'NO_SUPER')
    }
    if (superUser.password_hash !== null) {
      // 已经设过：这不是「首启」了，改口令走 PATCH /api/users/:id
      return sendError(reply, 409, '这台电脑已经设置过口令了。要改口令请到「账号」页。', 'ALREADY_SETUP')
    }
    const invalid = validatePassword(request.body.password)
    if (invalid) return sendError(reply, 400, invalid, ErrorCodes.INVALID_ARGUMENT)

    setPassword(superUser.id, request.body.password)
    // 设完立刻签发：用户刚证明了自己坐在主机前，没必要让他马上再输一遍
    issueSessionFor(reply, superUser.id, request.headers['user-agent'])
    touchLogin(superUser.id)
    return { user: toPublicUser(getUserById(superUser.id)!) }
  })

  typed.post('/api/session/logout', async (request, reply) => {
    clearSession(request, reply)
    // 登出永远成功：本来就没登录也算「现在没登录」，不是错误
    return { ok: true }
  })
}
