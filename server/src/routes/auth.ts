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
import { findLibraryByAccount, getLibraryById, updateLibraryAuth } from '../db/libraries.js'
import { startAuth, sendAuthInput, authStatus, stopAuth } from '../icloudpd/auth.js'
import { isCloudDiffBusy } from '../clouddiff/state.js'

/** 当前认证会话对应的库（认证完成时把库状态落为已认证） */
let authLibraryId: number | null = null

export async function registerAuthRoutes(app: FastifyInstance): Promise<void> {
  app.post('/api/auth', async (request, reply) => {
    const body = request.body as { libraryId?: number; username?: string } | null
    const libraryId = Number(body?.libraryId ?? 0)
    const username = (body?.username ?? '').trim()
    if (!Number.isInteger(libraryId) || libraryId <= 0) return reply.code(400).send({ error: 'libraryId 无效' })
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(username)) return reply.code(400).send({ error: '邮箱格式不正确' })

    const lib = getLibraryById(libraryId)
    if (!lib) return reply.code(404).send({ error: '库不存在' })

    /**
     * D-3：一个 Apple ID 只能绑一个库，**全库范围校验**（不看属于谁）。
     *
     * 校验必须放在 `startAuth` 之前：否则 icloudpd 会真的登录一次、库的 account
     * 被改成新账号，而另一个库仍然指着同一个账号 —— 删云端时两边连坐。
     * 先拦下来，用户拿到的是一句能看懂的话，且没有副作用。
     */
    const taken = findLibraryByAccount(username, lib.id)
    if (taken) {
      return reply.code(409).send({
        error: `该 Apple ID 已绑定到库「${taken.name}」，一个账号只能绑定一个库。若确实要换绑，请先在原库解除绑定。`,
      })
    }

    // 与云端对齐检查互斥：两者都跑 icloudpd 并写同一个 cookie 目录，
    // 并发时 session token 会被后写的覆盖，表现为「刚登录又要验证码」。
    if (isCloudDiffBusy()) {
      return reply.code(409).send({ error: '云端对齐检查执行中，请等待完成或取消后再登录' })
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

  app.post('/api/auth/input', async (request, reply) => {
    const body = request.body as { value?: string } | null
    const value = body?.value ?? ''
    if (!value) return reply.code(400).send({ error: '输入不能为空' })
    const session = await sendAuthInput(value)
    if (!session) return reply.code(409).send({ error: '没有进行中的认证会话' })
    return reply.send({ ok: true, auth: session })
  })

  app.get('/api/auth', async () => {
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
    return { auth: session }
  })

  app.post('/api/auth/cancel', async () => {
    authLibraryId = null
    stopAuth()
    return { ok: true }
  })
}
