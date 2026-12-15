/**
 * 应用账号会话路由
 *
 * 与 `routes/auth.ts` 的区别必须一眼看清：
 *   - `routes/auth.ts`  = **iCloud 账号**登录（icloudpd 要 Apple ID）
 *   - 本文件            = **应用账号**登录（谁在用这个相册应用）
 * 两者名字都叫 auth 会让后来的人改错文件，所以这里叫 session。
 *
 * 账号模型（2026-12 定稿）：
 *   一个部署只有**一个超管**（部分唯一索引兜底），其余是普通用户；一个用户**同一时刻
 *   只有一条会话**（`UNIQUE(user_id)`）。所以没有「设备列表 / 踢下线」这组接口——
 *   要让某人下线，改他的密码即可（改密码会作废其会话）。
 *
 * 安全口径：
 *   ① 登录失败一律「登录账号或密码不正确」，不区分「没这个人」和「密码错」
 *      （区分等于给了一个账号枚举器）
 *   ② 接管确认要放在**验密码之后**：先告诉对方「这个号正在另一台设备上用」，
 *      等于把「这个账号存在且在线」白送出去。
 *   ③ 没有「本机免登录」：所有设备一视同仁（见 http/session.ts 文件头）。
 */
import type { FastifyInstance } from 'fastify'
import { z, type ZodTypeProvider } from '../core/validation.js'
import { AppError, ErrorCodes, sendError } from '../core/errors.js'
import { currentUserOf, clearSession, issueSessionFor } from '../http/session.js'
import { config } from '../config.js'
import { createInitialSuper, InitialSetupCompleteError } from '../core/registry/bootstrap.js'
import {
  findUserByName,
  getUserById,
  countUsers,
  SuperAdminExistsError,
  UserNameTakenError,
  type UserRow,
  setPassword,
  toPublicUser,
  touchLogin,
  verifyPassword,
} from '../core/registry/users.js'
import { activeSessionOf, revokeUserSessions } from '../core/registry/sessions.js'

const loginBody = z.object({
  username: z.string({ message: '请输入登录账号' }).trim().min(1, '请输入登录账号').max(64, '登录账号过长'),
  // 密码不 trim：空格是有效字符（虽然 validatePassword 不允许新密码带空格，老账号可能有）
  password: z.string({ message: '请输入密码' }).min(1, '请输入密码'),
  /**
   * 接管已在别处的登录。
   *
   * 不传 = 发现有人在线时回 409 让用户确认；传 true = 直接把那台挤下去。
   * 做成两步而不是「静默踢掉」：这个应用的主场景是「客厅大屏常驻 + 手机随手看一眼」，
   * 静默踢会让大屏莫名其妙回到登录页，而用户根本没意识到是自己刚才在手机上登了录。
   */
  force: z.boolean().optional(),
})

const changePasswordBody = z.object({
  /** 旧密码要验一次：会话 cookie 可能留在没锁屏的机器上，不能让拿到 cookie 的人直接改走账号 */
  currentPassword: z.string({ message: '请输入当前密码' }).min(1, '请输入当前密码'),
  newPassword: z.string({ message: '请输入新密码' }).min(1, '请输入新密码').max(128, '新密码过长'),
})

const setupBody = z.object({
  username: z
    .string({ message: '请输入登录账号' })
    .trim()
    .min(2, '登录账号至少 2 位')
    .max(20, '登录账号不能超过 20 位')
    .regex(/^[A-Za-z0-9]+$/, '登录账号只能用字母或数字'),
  nickname: z
    .string({ message: '请输入用户名' })
    .trim()
    .min(1, '用户名不能为空')
    .max(16, '用户名不能超过 16 个字')
    .regex(/^[\u4e00-\u9fa5A-Za-z0-9]+$/, '用户名只能用中文、字母或数字'),
  password: z
    .string({ message: '请输入密码' })
    .min(6, '密码至少 6 位')
    .max(64, '密码不能超过 64 位')
    .regex(/^\S+$/, '密码不能包含空格'),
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
    const setupRequired = countUsers() === 0
    return {
      user: user ? toPublicUser(user) : null,
      setupRequired,
      ...(setupRequired ? { setupDefaults: config.initialAdmin } : {}),
    }
  })

  typed.post('/api/session/setup', { schema: { body: setupBody } }, async (request, reply) => {
    // 首次设置对未登录客户端开放，但阻止浏览器从其他站点代为提交创建账号。
    const origin = request.headers.origin
    if (origin) {
      let parsedOrigin: URL
      try {
        parsedOrigin = new URL(origin)
      } catch {
        return sendError(reply, 403, '首次设置只允许从当前站点提交', 'SETUP_ORIGIN_DENIED')
      }
      const requestOrigin = new URL(`${request.protocol}://${request.headers.host}`).origin
      if (parsedOrigin.origin !== requestOrigin) {
        return sendError(reply, 403, '首次设置只允许从当前站点提交', 'SETUP_ORIGIN_DENIED')
      }
    }

    let user: UserRow
    try {
      user = createInitialSuper(request.body)
    } catch (err) {
      if (err instanceof InitialSetupCompleteError || err instanceof SuperAdminExistsError) {
        throw new AppError(409, 'SETUP_COMPLETED', '管理员已设置，请刷新页面后登录')
      }
      if (err instanceof UserNameTakenError) {
        throw new AppError(409, 'USERNAME_TAKEN', `登录账号「${err.username}」已被占用`)
      }
      throw err
    }

    issueSessionFor(reply, user.id, request.headers['user-agent'])
    touchLogin(user.id)
    return { user: toPublicUser(user) }
  })

  typed.post('/api/session/login', { schema: { body: loginBody } }, async (request, reply) => {
    const { username, password, force } = request.body
    const user = findUserByName(username)
    // 文案不区分「没这个人」与「密码错」：区分就是账号枚举器
    if (!user) return sendError(reply, 401, '登录账号或密码不正确', 'LOGIN_FAILED')
    // 历史遗留的无密码账号（现在所有写入路径都会带密码）：防御性拒绝，不当作「空密码可登录」
    if (user.password_hash === null) {
      return sendError(reply, 403, '这个账号还没有设置密码，请在管理台为它设置一个。', 'PASSWORD_NOT_SET')
    }
    const ok = await verifyPassword(user, password)
    if (!ok) return sendError(reply, 401, '登录账号或密码不正确', 'LOGIN_FAILED')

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

  typed.post('/api/session/logout', async (request, reply) => {
    clearSession(request, reply)
    // 登出永远成功：本来就没登录也算「现在没登录」，不是错误
    return { ok: true }
  })

  /**
   * 改自己的密码（所有人可用，不需要超管）。
   *
   * 要求验旧密码：会话 cookie 是「有就代表登录」，未必代表「坐在机器前的是本人」
   * （没锁屏的电脑、借出去的手机）。改密码是能改走账号的操作，必须再证明一次。
   *
   * 改完作废其它会话、保留当前这条：和改别人的密码同一条口径，
   * 否则用户改完密码发现自己在另一台设备上还登录着，等于没改。
   * 同时把 `password_is_default` 清零——顶栏「建议修改」的提示条从此不再出现。
   */
  typed.post('/api/session/password', { schema: { body: changePasswordBody } }, async (request, reply) => {
    const user = currentUserOf(request)
    if (!user) return sendError(reply, 401, '请先登录', 'UNAUTHENTICATED')
    const ok = await verifyPassword(user, request.body.currentPassword)
    if (!ok) return sendError(reply, 400, '当前密码不正确', 'BAD_PASSWORD')
    try {
      setPassword(user.id, request.body.newPassword)
    } catch (err) {
      return sendError(reply, 400, (err as Error).message, ErrorCodes.INVALID_ARGUMENT)
    }
    revokeUserSessions(user.id, request.currentSessionHash ?? undefined)
    return { user: toPublicUser(getUserById(user.id)!) }
  })
}
