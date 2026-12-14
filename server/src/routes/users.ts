/**
 * 账号管理接口（超管专用）
 *
 * 设计口径（来自 §4.8）：管理台是「别退化」而不是新权力——
 * 单用户时代库列表天然就是全局视图，加了账号体系后普通用户只看得到自己的库，
 * 所以要给超管留一个「谁有账号、各自有哪些库、谁在线」的地方。
 *
 * 三条克制：
 *   ① 只回库级聚合（照片数 / 占用 / 认证状态），**不回文件名**——
 *      超管能代管操作，没有「翻看别人相册内容」的正当需求；
 *   ② 权限只认 `is_super`。没有「本机 = 免检」这种东西（同 http/session.ts 的告诫）；
 *   ③ 不做「停用账号」：users 表没有 disabled_at 列，加列要动 schema 迁移。
 *      当前语义下「改密码」就是「强制该账号下线」——改密码会作废其会话。
 *
 * 两个术语（2026-12-14 统一，见 core/registry/users.ts 文件头）：
 *   登录账号 = `username`（登录用，不可改）；用户名 = `nickname`（只显示，可改）。
 *
 * 没有「改角色」接口：唯一超管是产品约束，由 `idx_users_single_super` 保证。
 * 换人只能走 `npm run admin:reset` 那条后路，不做成按钮。
 */
import type { FastifyInstance, FastifyRequest } from 'fastify'
import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import { z, type ZodTypeProvider } from '../core/validation.js'
import { sendError } from '../core/errors.js'
import { currentUserOf } from '../http/session.js'
import {
  SuperAdminExistsError,
  UserNameTakenError,
  createUser,
  deleteUser,
  getUserById,
  listUsers,
  setPassword,
  toPublicUser,
  updateUser,
  type UserRow,
} from '../core/registry/users.js'
import { activeSessionOf, revokeUserSessions } from '../core/registry/sessions.js'
import { listLibraries, listLibrariesOf, transferLibraries, type LibraryRow } from '../db/libraries.js'
import { countAssetsCached, countCacheToken } from '../libraries/counts.js'

const createBody = z.object({
  username: z.string({ message: '请输入登录账号' }).trim().min(1, '请输入登录账号').max(32, '登录账号过长'),
  /** 用户名（昵称）：不填则用登录账号兜底，避免界面上出现「无名用户」 */
  nickname: z.string().trim().max(32, '用户名过长').optional(),
  /** 必填：所有账号都必须能独立登录，不存在「无密码账号」 */
  password: z.string({ message: '请输入密码' }).min(1, '请输入密码'),
})

const patchBody = z
  .object({
    nickname: z.string().trim().max(32, '用户名过长').nullable().optional(),
    /** 只接受新密码，不再接受 null——「清空密码」会造出一个谁也登不进的账号 */
    password: z.string({ message: '请输入密码' }).min(1, '请输入密码').optional(),
  })
  .refine((v) => v.nickname !== undefined || v.password !== undefined, {
    message: '没有要修改的内容',
  })

export const idParams = z.object({
  id: z.coerce.number({ message: '账号 id 无效' }).int('账号 id 无效').positive('账号 id 无效'),
})

/**
 * 超管校验：401（没登录）与 403（不是超管）必须分开，前端要分别处理。
 *
 * 只认 `is_super`，**不认「本机回环」**：回环本身会把请求签成超管身份，
 * 再写一条「本机 = 免检」只会成为将来的后门。
 */
function requireSuper(request: FastifyRequest) {
  const user = currentUserOf(request)
  if (!user) return { error: { status: 401 as const, message: '请先登录', code: 'UNAUTHENTICATED' } }
  if (user.is_super !== 1) {
    return { error: { status: 403 as const, message: '只有超管可以管理账号', code: 'FORBIDDEN' } }
  }
  return { user }
}

/**
 * 管理台里的用户行：公开信息 + 聚合数（库数、总体积、是否在线）。
 *
 * 用「在线与否」而不是「设备数」：单会话下设备数只可能是 0 或 1，
 * 显示成「1 设备」既啰嗦又容易读成「他有一台设备」。真正有意义的信息是
 * 「这个账号现在有没有人在用」——超管要判断的也是这个。
 *
 * `totalBytes` 是删账号前唯一能让人判断「这一下会动到多少东西」的数字。
 * 它要按库逐个开只读连接算（见 libraryBytes），但管理台是低频页面，
 * 家用场景一个账号顶多几个库，多开几次连接比维护一个池子省心。
 */
function adminView(user: UserRow) {
  const libraries = listLibraries().filter((l) => l.owner_user_id === user.id)
  return {
    ...toPublicUser(user),
    createdAt: user.created_at,
    lastLoginAt: user.last_login_at,
    libraryCount: libraries.length,
    totalBytes: libraries.reduce((sum, l) => sum + libraryBytes(l.cache_dir), 0),
    online: activeSessionOf(user.id) !== null,
  }
}

/**
 * 库占用（字节）。
 *
 * 为什么不复用 `getDb()`：那是「当前请求作用域」的连接，管理台要同时看多个别人的库，
 * 用它会串到当前激活库上。这里按库路径开一个只读连接，用完立刻关——
 * 管理台是低频页面，多开一次连接比留一个池子省心。
 */
function libraryBytes(cacheDir: string): number {
  const dbPath = path.join(cacheDir, 'library.db')
  if (!fs.existsSync(dbPath)) return 0
  const db = new Database(dbPath, { readonly: true })
  try {
    const row = db.prepare(`SELECT COALESCE(SUM(file_size), 0) AS b FROM assets`).get() as { b: number }
    return row.b
  } catch {
    // 老库可能还没有 file_size 列：没有占用数据比让整个管理台报错好
    return 0
  } finally {
    db.close()
  }
}

/** 管理台里的库行：只给聚合与状态，不给 cookie 目录、不给文件名 */
function libraryView(lib: LibraryRow, token: string) {
  const counts = countAssetsCached(path.join(lib.cache_dir, 'library.db'), token)
  return {
    totalBytes: libraryBytes(lib.cache_dir),
    id: lib.id,
    name: lib.name,
    account: lib.account,
    authStatus: lib.auth_status,
    lastSyncAt: lib.last_sync_at,
    active: lib.active === 1,
    ...counts,
  }
}

/**
 * 把某账号名下的全部库转给指定用户，撞名时抛出**能读懂**的错误。
 *
 * 唯一索引是 `(owner_user_id, name)`，所以「超管名下已有一个同名库」会让 UPDATE 直接抛
 * `SQLITE_CONSTRAINT_UNIQUE`。那句英文对用户毫无意义，而这件事其实很好说清：
 * 就是某两个库重名了。所以先查一遍再改——查完到改之间有极小的窗口，
 * 但这条路径只在管理台手工触发，不存在并发。
 *
 * **不做自动改名**：把「家庭照片」悄悄改成「家庭照片 (2)」是让用户下次看到一个
 * 自己没建过的库名，而这条路径本来就该由人决定怎么办（改个名再来，或者先删一个）。
 */
function transferAllOf(from: UserRow, toUserId: number): Array<{ id: number; name: string }> {
  const owned = listLibrariesOf(from.id)
  if (owned.length === 0) return []
  const taken = new Set(listLibrariesOf(toUserId).map((l) => l.name))
  const clashes = owned.filter((l) => taken.has(l.name))
  if (clashes.length > 0) {
    throw new Error(
      `你名下已经有同名照片库：${clashes.map((l) => `「${l.name}」`).join('、')}。` +
        `请先给其中一个改名，再转移。`,
    )
  }
  transferLibraries(
    owned.map((l) => l.id),
    toUserId,
  )
  return owned.map((l) => ({ id: l.id, name: l.name }))
}

export async function registerUserRoutes(app: FastifyInstance): Promise<void> {
  const typed = app.withTypeProvider<ZodTypeProvider>()

  typed.get('/api/users', async (request, reply) => {
    const guard = requireSuper(request)
    if (guard.error) return sendError(reply, guard.error.status, guard.error.message, guard.error.code)
    reply.header('Cache-Control', 'no-store')
    return { users: listUsers().map(adminView) }
  })

  typed.post('/api/users', { schema: { body: createBody } }, async (request, reply) => {
    const guard = requireSuper(request)
    if (guard.error) return sendError(reply, guard.error.status, guard.error.message, guard.error.code)
    try {
      const user = createUser({
        username: request.body.username,
        // 昵称留空就用登录账号兜底：界面上总要有个称呼
        nickname: request.body.nickname || request.body.username,
        password: request.body.password,
      })
      return reply.code(201).send({ user: adminView(user) })
    } catch (err) {
      if (err instanceof UserNameTakenError) return sendError(reply, 409, err.message, 'USERNAME_TAKEN')
      if (err instanceof SuperAdminExistsError) {
        return sendError(reply, 409, err.message, 'SUPER_ADMIN_EXISTS')
      }
      // validateUsername / validateNickname / validatePassword 的中文文案可以原样给用户看
      return sendError(reply, 400, (err as Error).message, 'INVALID_USER')
    }
  })

  typed.patch('/api/users/:id', { schema: { params: idParams, body: patchBody } }, async (request, reply) => {
    const guard = requireSuper(request)
    if (guard.error) return sendError(reply, guard.error.status, guard.error.message, guard.error.code)
    const target = getUserById(request.params.id)
    if (!target) return sendError(reply, 404, '账号不存在', 'USER_NOT_FOUND')

    // 超管身份不可改：唯一超管是产品约束（`idx_users_single_super` 兜底），
    // 入口上连「降级」都不提供——没有降级动作，就不存在「最后一个超管被降级」这种状态。
    try {
      if (request.body.password !== undefined) {
        setPassword(target.id, request.body.password)
        // 改密码必须让旧会话失效，否则「改密码」对已经登录的设备毫无作用。
        // 改的是自己 → 保留当前这一条，别把自己也踢出去。
        revokeUserSessions(
          target.id,
          target.id === guard.user.id ? (request.currentSessionHash ?? undefined) : undefined,
        )
      }
      const updated = updateUser(target.id, { nickname: request.body.nickname })
      return { user: adminView(updated ?? target) }
    } catch (err) {
      return sendError(reply, 400, (err as Error).message, 'INVALID_USER')
    }
  })

  typed.get('/api/users/:id/libraries', { schema: { params: idParams } }, async (request, reply) => {
    const guard = requireSuper(request)
    if (guard.error) return sendError(reply, guard.error.status, guard.error.message, guard.error.code)
    const target = getUserById(request.params.id)
    if (!target) return sendError(reply, 404, '账号不存在', 'USER_NOT_FOUND')
    const token = countCacheToken()
    return {
      libraries: listLibraries()
        .filter((l) => l.owner_user_id === target.id)
        .map((l) => libraryView(l, token)),
    }
  })

  /**
   * 把某账号名下的**全部库**转给当前超管（S4 的「一键转库」）。
   *
   * 为什么目标写死「当前超管」而不接受 `toUserId`：这个动作存在的唯一理由是
   * 「要删这个账号了，先把库捞出来」。转到第三方是另一件事（二期的转移归属），
   * 混在一个接口里会让「删账号」这条路径多出一个需要校验的目标参数。
   *
   * 只改一行 `owner_user_id`，磁盘上的东西一个字节都不动——目录是 `lib<id>`，
   * 与归属人无关。所以这条路径比「代删 + 重建」安全得多，也是 D-3 修订的依据。
   */
  typed.post(
    '/api/users/:id/transfer-libraries',
    { schema: { params: idParams } },
    async (request, reply) => {
      const guard = requireSuper(request)
      if (guard.error) return sendError(reply, guard.error.status, guard.error.message, guard.error.code)
      const target = getUserById(request.params.id)
      if (!target) return sendError(reply, 404, '账号不存在', 'USER_NOT_FOUND')
      if (target.id === guard.user.id) {
        return sendError(reply, 409, '这些库本来就在你名下，不需要转移', 'TRANSFER_TO_SELF')
      }
      try {
        return transferAllOf(target, guard.user.id)
      } catch (err) {
        return sendError(reply, 409, (err as Error).message, 'LIBRARY_NAME_TAKEN')
      }
    },
  )

  /**
   * 删除账号（S4）。
   *
   * 三条硬约束，每条都对应一次真实的数据损失：
   *   ① **超管不能被删**。系统永远得有一个能管账号的人；删了他，`admin:reset`
   *      是唯一的后路，而那是「能进命令行」才有的后路。
   *   ② **不能删自己**。同上，自己就是超管时这一条与①重合，但仍然显式写一句——
   *      将来若出现第二个管理角色，这里不必再想一遍。
   *   ③ **名下有库时必须先处置**。库行带 `owner_user_id NOT NULL REFERENCES users(id)`，
   *      但外键在本项目的连接上不生效（见 core/registry/sessions.ts 的告诫），
   *      删了用户会留下一批 `owner_user_id` 指向空气的库：谁都看不见、谁都删不掉，
   *      而磁盘上的照片还在。所以要么先转走（`transferLibraries: true`），
   *      要么先把库删掉，二选一之后才允许删账号。
   *
   * 会话必须显式作废：`sessions` 上的 CASCADE 同样依赖 foreign_keys=ON，不能押在它上面。
   */
  typed.delete('/api/users/:id', { schema: { params: idParams } }, async (request, reply) => {
    const guard = requireSuper(request)
    if (guard.error) return sendError(reply, guard.error.status, guard.error.message, guard.error.code)
    const target = getUserById(request.params.id)
    if (!target) return sendError(reply, 404, '账号不存在', 'USER_NOT_FOUND')
    if (target.is_super === 1) {
      return sendError(reply, 409, '超级管理员不能删除——删了就没人能管账号了', 'CANNOT_DELETE_SUPER')
    }
    if (target.id === guard.user.id) {
      return sendError(reply, 409, '不能删除自己的账号', 'CANNOT_DELETE_SELF')
    }

    const body = request.body as { transferLibraries?: boolean } | null
    const owned = listLibrariesOf(target.id)

    if (owned.length > 0 && body?.transferLibraries !== true) {
      // 明细给前端：弹窗里要列出「会被转走的是哪几个库」，而不是只说「有 3 个库」
      return reply.code(409).send({
        error:
          `「${target.username}」名下还有 ${owned.length} 个照片库。` +
          `请先把它们转给你，或先删掉这些库，再删除账号。`,
        code: 'USER_HAS_LIBRARIES',
        details: {
          libraryCount: owned.length,
          libraries: owned.map((l) => ({ id: l.id, name: l.name })),
        },
      })
    }

    try {
      // 先转库再删号：转库失败就直接返回（账号还在，可重试），
      // 不会留下「库转走了一半、账号已经没了」的状态
      const transferred =
        owned.length > 0 && body?.transferLibraries === true ? transferAllOf(target, guard.user.id) : []
      revokeUserSessions(target.id)
      deleteUser(target.id)
      return { deleted: target.username, transferred }
    } catch (err) {
      return sendError(reply, 409, (err as Error).message, 'LIBRARY_NAME_TAKEN')
    }
  })
}
