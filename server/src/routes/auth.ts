/**
 * iCloud 认证路由（网页端自绘面板 + 后端桥接 icloudpd 内嵌 webui 服务）
 *
 * POST /api/auth {libraryId, username} ：启动认证进程（auth-only）
 * POST /api/auth/input {value}          ：提交密码 / 验证码（经本机回环 HTTP 转交 icloudpd）
 * GET  /api/auth                        ：查询当前认证状态（前端轮询）
 * POST /api/auth/cancel                 ：取消认证
 *
 * 安全：密码/验证码只经 127.0.0.1 回环进入 icloudpd 内存；不写日志、不落盘、不做任何持久化。
 */
import type { FastifyInstance } from 'fastify'
import { z, type ZodTypeProvider } from '../core/validation.js'
import { sendError } from '../core/errors.js'
import { findLibraryByAccount, getLibraryById, updateLibraryAuth } from '../db/libraries.js'
import { startAuth, sendAuthInput, authStatus, stopAuth } from '../icloudpd/auth.js'
import { isCloudDiffBusy } from '../clouddiff/state.js'

/**
 * 发起认证的入参（阶段 2-3 迁到 zod）。
 *
 * 三个约束的文案与改造前手写的 400 一一对应（libraryId 无效 / 邮箱格式不正确），
 * 换的只是「谁来判」：现在是 schema 在 handler 之前拦，handler 里不再有参数分支。
 * `username` 用 trim + 正则：Apple ID 是邮箱，前后空格是复制粘贴带进来的，
 * 但**大小写与内部空格必须原样保留**——trim 不能写成 replace。
 */
const authBody = z.object({
  libraryId: z.coerce.number({ message: 'libraryId 无效' }).int('libraryId 无效').positive('libraryId 无效'),
  username: z
    .string({ message: '邮箱格式不正确' })
    .trim()
    .regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/, '邮箱格式不正确'),
})

/** 密码/验证码：不 trim（密码里的空格是有效字符），只要求非空 */
const authInputBody = z.object({
  value: z.string({ message: '输入不能为空' }).min(1, '输入不能为空'),
})

/** 当前认证会话对应的库（认证完成时把库状态落为已认证） */
let authLibraryId: number | null = null

export async function registerAuthRoutes(app: FastifyInstance): Promise<void> {
  const typed = app.withTypeProvider<ZodTypeProvider>()

  typed.post('/api/auth', { schema: { body: authBody } }, async (request, reply) => {
    const { libraryId, username } = request.body

    const lib = getLibraryById(libraryId)
    if (!lib) return reply.code(404).send({ error: '库不存在' })

    /**
     * 归属校验（S3 补）。
     *
     * 这条路由的库来自 **body.libraryId**，不是 URL，所以它被 `exemptWriteAction`
     * 从写权限钩子里豁免了——豁免的理由写的是「由 routes/auth.ts 自己核对归属」，
     * 但代码里**从来没有这句核对**。后果不是理论风险：任何一个登录用户
     * POST `{libraryId: 别人的库, username: 自己的邮箱}`，就能
     *   ① 把别人的库 account 改成自己的 Apple ID（`updateLibraryAuth` 直接写库）
     *   ② 在别人的 cookie_dir 里落一份自己的 icloudpd 会话
     *   ③ 之后同步/对齐都用这个会话跑在别人的库上
     * 这是写操作，而且改的是别人的数据，必须 owner。
     *
     * 超管也不例外：managed 的权限止于元信息（§4），认证算写。
     */
    const user = request.currentUser
    if (!user || lib.owner_user_id !== user.id) {
      return sendError(
        reply,
        403,
        `「${lib.name}」不属于你，不能为它关联 iCloud 账号`,
        'LIBRARY_MANAGED_ONLY',
      )
    }

    /**
     * D-3：一个 Apple ID 只能绑一个库，**全库范围校验**（不看属于谁）。
     *
     * 校验必须放在 `startAuth` 之前：否则 icloudpd 会真的登录一次、库的 account
     * 被改成新账号，而另一个库仍然指着同一个账号 —— 删云端时两边连坐。
     * 先拦下来，用户拿到的是一句能看懂的话，且没有副作用。
     */
    const taken = findLibraryByAccount(username, lib.id)
    if (taken) {
      // 精确码 ACCOUNT_TAKEN：前端将来可以据此直接跳到「原库解除绑定」，
      // 不必再靠中文字符串匹配（阶段 2-2 定的码，2-3 在这里第一次用上）
      return sendError(
        reply,
        409,
        `该 Apple ID 已绑定到库「${taken.name}」，一个账号只能绑定一个库。若确实要换绑，请先在原库解除绑定。`,
        'ACCOUNT_TAKEN',
      )
    }

    // 与云端对齐检查互斥：两者都跑 icloudpd 并写同一个 cookie 目录，
    // 并发时 session token 会被后写的覆盖，表现为「刚登录又要验证码」。
    if (isCloudDiffBusy()) {
      return sendError(reply, 409, '云端对齐检查执行中，请等待完成或取消后再登录', 'CLOUD_DIFF_BUSY')
    }

    // 认证成功 → 进程退出那一刻就把库状态落为已认证（onSuccess 回调）。
    // 旧实现把这个写入放在 GET /api/auth 里靠前端轮询触发，用户提前关面板就永久丢失。
    const session = startAuth(username, lib.cookie_dir, {
      onSuccess: () => updateLibraryAuth(lib.id, { auth_status: 'authed' }),
    })
    if (session.stage === 'error') {
      return reply.code(500).send({ error: session.message })
    }
    authLibraryId = lib.id
    // 记录账号（认证中/成功均保留，供下载与巡检使用）。
    // 注意：开始认证不重置 auth_status——「刷新链接」的库应保持原「已链接/过期」显示，
    //       只有认证完成 → authed、同步遇 cookie 失效 → expired 才写入，避免取消/失败把状态打回未链接。
    updateLibraryAuth(lib.id, { account: username })
    return reply.send({ ok: true, auth: session })
  })

  typed.post('/api/auth/input', { schema: { body: authInputBody } }, async (request, reply) => {
    /**
     * 归属校验（S3 补）。认证会话是**全局单例**，`/api/auth/input` 却从不看
     * libraryId——别人只要在你认证到一半时 POST 一个验证码，就能把密码/验证码
     * 投进你的会话里。所以这里必须确认「进行中的认证是你自己的库」。
     */
    const user = request.currentUser
    if (authLibraryId !== null) {
      const lib = getLibraryById(authLibraryId)
      if (lib && (!user || lib.owner_user_id !== user.id)) {
        return sendError(reply, 403, '这个认证会话属于别人的照片库，你不能继续', 'LIBRARY_MANAGED_ONLY')
      }
    }
    const session = await sendAuthInput(request.body.value)
    if (!session) return reply.code(409).send({ error: '没有进行中的认证会话' })
    return reply.send({ ok: true, auth: session })
  })

  app.get('/api/auth', async (request, reply) => {
    const session = authStatus()
    // 兜底：正常情况下 applyAuthExit 的 onSuccess 已在进程退出时写过库，
    // 这里只补「回调异常/进程被外部结束」的漏，且仅当状态还没落成 authed 才写。
    if (session?.stage === 'done' && authLibraryId !== null) {
      const lib = getLibraryById(authLibraryId)
      if (lib && lib.auth_status !== 'authed') {
        updateLibraryAuth(authLibraryId, { auth_status: 'authed' })
      }
      authLibraryId = null
    }
    /**
     * 别人的认证会话对你不返回任何内容（S3）。
     *
     * 认证状态里带 stage/message，而 message 在失败时会带 icloudpd 的原始输出——
     * 那可能包含邮箱、错误码。既然这不是你的库，就不该看到它的进度。
     */
    const user = request.currentUser
    if (session && authLibraryId !== null) {
      const lib = getLibraryById(authLibraryId)
      if (lib && (!user || lib.owner_user_id !== user.id)) return reply.send({ auth: null })
    }
    return { auth: session }
  })

  app.post('/api/auth/cancel', async (request, reply) => {
    /**
     * 取消同样要判归属（S3）：认证是全局单例，任何人都能 `POST /api/auth/cancel`
     * 把别人正在进行的认证打断——一个纯粹的骚扰面，一条 if 就能关掉。
     */
    const user = request.currentUser
    if (authLibraryId !== null) {
      const lib = getLibraryById(authLibraryId)
      if (lib && (!user || lib.owner_user_id !== user.id)) {
        return sendError(reply, 403, '这个认证会话属于别人的照片库，你不能取消', 'LIBRARY_MANAGED_ONLY')
      }
    }
    authLibraryId = null
    stopAuth()
    return { ok: true }
  })
}
