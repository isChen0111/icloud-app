/**
 * iCloud 认证路由（网页端自绘面板 + 后端桥接 icloudpd 内嵌 webui 服务）
 *
 * POST /api/auth {libraryId, username} ：启动认证进程（auth-only）
 * POST /api/auth/input {value}          ：提交密码 / 验证码（经本机回环 HTTP 转交 icloudpd）
 * GET  /api/auth?libraryId=             ：查询当前认证状态（前端轮询）
 * POST /api/auth/cancel                 ：取消认证
 *
 * 多库运行时（2026-12-17）：
 *   - 认证服务端口 8080 是真实硬件资源冲突，因此保持「全局单交互会话」；
 *   - 但会话必须记住所属 libraryId：切库（纯前端）不会停认证，其他库/用户的认证请求
 *     在会话进行中会被明确拒绝（不打断正在进行的登录），GET 只向所属库的 owner 展示进度；
 *   - 删库时由 deleteFlow 调 stopAuthForLibrary 停掉该库的认证。
 *
 * 安全：密码/验证码只经 127.0.0.1 回环进入 icloudpd 内存；不写日志、不落盘、不做任何持久化。
 */
import type { FastifyInstance } from 'fastify'
import { z, type ZodTypeProvider } from '../core/validation.js'
import { ErrorCodes, sendError } from '../core/errors.js'
import {
  findLibraryByAccount,
  getLibraryById,
  normalizeAppleAccount,
  updateLibraryAuth,
} from '../db/libraries.js'
import {
  startAuth,
  sendAuthInput,
  authStatus,
  stopAuth,
  currentAuthLibraryId,
  isAuthStageBusy,
  isAnyAuthBusy,
} from '../icloudpd/auth.js'
import { isCloudDiffBusyFor } from '../clouddiff/state.js'
import { isSyncBusy } from '../icloudpd/sync.js'

const authBody = z.object({
  libraryId: z.coerce.number({ message: 'libraryId 无效' }).int('libraryId 无效').positive('libraryId 无效'),
  username: z.string({ message: '请输入 Apple ID' }).trim().min(1, '请输入 Apple ID'),
})

/** 密码/验证码：不 trim（密码里的空格是有效字符），只要求非空 */
const authInputBody = z.object({
  value: z.string({ message: '输入不能为空' }).min(1, '输入不能为空'),
})

export async function registerAuthRoutes(app: FastifyInstance): Promise<void> {
  const typed = app.withTypeProvider<ZodTypeProvider>()

  typed.post('/api/auth', { schema: { body: authBody } }, async (request, reply) => {
    const { libraryId } = request.body
    const username = normalizeAppleAccount(request.body.username)
    if (!username) {
      return sendError(reply, 400, '请输入正确的 Apple ID（邮箱或手机号）', ErrorCodes.INVALID_ARGUMENT)
    }

    const lib = getLibraryById(libraryId)
    if (!lib) return reply.code(404).send({ error: '库不存在' })

    // 归属校验：认证算写操作，只能为自己的库关联账号
    const user = request.currentUser
    if (!user || lib.owner_user_id !== user.id) {
      return sendError(
        reply,
        403,
        `「${lib.name}」不属于你，不能为它关联 iCloud 账号`,
        'LIBRARY_MANAGED_ONLY',
      )
    }

    // 一个 Apple ID 只能绑一个库（全库范围校验，理由见旧注释）
    const taken = findLibraryByAccount(username, lib.id)
    if (taken) {
      return sendError(
        reply,
        409,
        `该 Apple ID 已绑定到库「${taken.name}」，一个账号只能绑定一个库。若确实要换绑，请先在原库解除绑定。`,
        'ACCOUNT_TAKEN',
      )
    }

    // 单交互会话：已有活跃认证时绝不启动新进程（startAuth 会 stopAuth 杀掉旧进程）
    if (isAnyAuthBusy()) {
      const ownerId = currentAuthLibraryId()
      if (ownerId === lib.id) {
        return reply.code(409).send({ error: '该库正在进行 iCloud 登录，请完成或取消当前登录' })
      }
      const other = ownerId !== null ? getLibraryById(ownerId) : null
      const sameOwner = other !== null && other.owner_user_id === user.id
      return reply.code(409).send({
        error: sameOwner
          ? `另一个照片库「${other!.name}」正在进行 iCloud 登录，请先完成或取消后再登录本库`
          : '已有其他登录流程正在进行中，请稍候再试',
      })
    }

    // 同库互斥：云对比/同步都会共用该库 cookie 目录
    if (isCloudDiffBusyFor(lib.id)) {
      return sendError(reply, 409, '云端对齐检查执行中，请等待完成或取消后再登录', 'CLOUD_DIFF_BUSY')
    }
    if (isSyncBusy(lib.id)) {
      return sendError(reply, 409, '同步任务执行中，请等待完成或取消后再登录', 'SYNC_BUSY')
    }

    // 认证成功 → 进程退出那一刻就把库状态落为已认证（onSuccess 回调）
    const session = startAuth(username, lib.cookie_dir, {
      libraryId: lib.id,
      onSuccess: () => updateLibraryAuth(lib.id, { auth_status: 'authed' }),
    })
    if (session.stage === 'error') {
      return reply.code(500).send({ error: session.message })
    }
    updateLibraryAuth(lib.id, { account: username })
    return reply.send({ ok: true, auth: session })
  })

  typed.post('/api/auth/input', { schema: { body: authInputBody } }, async (request, reply) => {
    // 认证会话是全局单例：只允许会话所属库的 owner 提交
    const ownerId = currentAuthLibraryId()
    const user = request.currentUser
    if (ownerId !== null) {
      const lib = getLibraryById(ownerId)
      if (lib && (!user || lib.owner_user_id !== user.id)) {
        return sendError(reply, 403, '这个认证会话属于别人的照片库，你不能继续', 'LIBRARY_MANAGED_ONLY')
      }
    }
    const session = await sendAuthInput(request.body.value)
    if (!session) return reply.code(409).send({ error: '没有进行中的认证会话' })
    return reply.send({ ok: true, auth: session })
  })

  app.get('/api/auth', async (request, reply) => {
    const query = request.query as { libraryId?: string }
    const requestedId = query.libraryId !== undefined ? Number(query.libraryId) : null
    const ownerId = currentAuthLibraryId()
    const session = authStatus()

    // 兜底落库（进程退出回调异常/外部结束时补一次）
    if (session?.stage === 'done' && ownerId !== null) {
      const lib = getLibraryById(ownerId)
      if (lib && lib.auth_status !== 'authed') {
        updateLibraryAuth(ownerId, { auth_status: 'authed' })
      }
    }

    // 没有会话 / 会话属于其他库（明确传了 libraryId 时）→ 不给当前库展示
    if (!session) return { auth: null, busyElsewhere: false }
    if (requestedId !== null && ownerId !== null && requestedId !== ownerId) {
      return { auth: null, busyElsewhere: isAuthStageBusy(session.stage) }
    }

    // 别人的认证会话不返回任何内容（S3：message 可能带 icloudpd 原始输出）
    const user = request.currentUser
    if (ownerId !== null) {
      const lib = getLibraryById(ownerId)
      if (lib && (!user || lib.owner_user_id !== user.id)) {
        return { auth: null, busyElsewhere: false }
      }
    }
    return { auth: session }
  })

  app.post('/api/auth/cancel', async (request, reply) => {
    // 取消同样要判归属：认证是全局单例，不能让别人打断
    const ownerId = currentAuthLibraryId()
    const user = request.currentUser
    if (ownerId !== null) {
      const lib = getLibraryById(ownerId)
      if (lib && (!user || lib.owner_user_id !== user.id)) {
        return sendError(reply, 403, '这个认证会话属于别人的照片库，你不能取消', 'LIBRARY_MANAGED_ONLY')
      }
    }
    stopAuth()
    return { ok: true }
  })
}
