/**
 * 账号管理接口（阶段 4-C 第 2 项，超管专用）
 *
 * 设计口径（来自 §4.8）：管理台是「别退化」而不是新权力——
 * 单用户时代库列表天然就是全局视图，加了账号体系后普通用户只看得到自己的库，
 * 所以要给超管留一个「谁有账号、各自有哪些库、哪些设备登录着」的地方。
 *
 * 三条克制：
 *   ① 只回库级聚合（照片数 / 占用 / 认证状态），**不回文件名**——
 *      超管能代管操作，没有「翻看别人相册内容」的正当需求；
 *   ② 权限只认 `role === 'owner'`，不认「本机回环」。本机回环已经自动签成 owner，
 *      多写一条「本机 = 免检」只会在将来某天变成后门（同 http/session.ts 的告诫）；
 *   ③ 不做「停用账号」：users 表没有 disabled_at 列，加列要动 schema 迁移。
 *      在迁移之前，管理台能做的是「改口令 / 改角色」——改口令会顺手踢掉该用户所有会话，
 *      这就是当前语义下的「强制下线」。真正的停用等 §4.3 的 disabled_at 落地。
 */
import type { FastifyInstance, FastifyRequest } from 'fastify'
import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import { z, type ZodTypeProvider } from '../core/validation.js'
import { sendError } from '../core/errors.js'
import { currentUserOf } from '../http/session.js'
import {
  UserNameTakenError,
  createUser,
  getUserById,
  listUsers,
  setPassword,
  toPublicUser,
  updateUser,
  type UserRow,
} from '../core/registry/users.js'
import { listUserSessions, revokeUserSessions } from '../core/registry/sessions.js'
import { listLibraries, type LibraryRow } from '../db/libraries.js'
import { countAssetsCached, countCacheToken } from '../libraries/counts.js'
import { devicesOf, revokeDeviceOf } from './session.js'

const createBody = z.object({
  username: z
    .string({ message: '请输入用户名' })
    .trim()
    .min(1, '请输入用户名')
    .max(32, '用户名不能超过 32 个字'),
  displayName: z.string().trim().max(32, '显示名不能超过 32 个字').optional(),
  /** 不传 = 不设口令（只能在本机使用）；传了就要求达到口令强度 */
  password: z.string().min(1, '口令不能为空').optional(),
  role: z.enum(['owner', 'member'], { message: '角色只能是 owner 或 member' }).optional(),
})

const patchBody = z
  .object({
    displayName: z.string().trim().max(32, '显示名不能超过 32 个字').nullable().optional(),
    /** 传 null = 清空口令（回到「仅本机可用」） */
    password: z.string().min(1, '口令不能为空').nullable().optional(),
    role: z.enum(['owner', 'member'], { message: '角色只能是 owner 或 member' }).optional(),
  })
  .refine((v) => v.displayName !== undefined || v.password !== undefined || v.role !== undefined, {
    message: '没有要修改的内容',
  })

export const idParams = z.object({
  id: z.coerce.number({ message: '账号 id 无效' }).int('账号 id 无效').positive('账号 id 无效'),
})

/** 超管校验：401（没登录）与 403（不是超管）必须分开，前端要分别处理 */
function requireOwner(request: FastifyRequest) {
  const user = currentUserOf(request)
  if (!user) return { error: { status: 401 as const, message: '请先登录', code: 'UNAUTHENTICATED' } }
  if (user.role !== 'owner') {
    return { error: { status: 403 as const, message: '只有超管可以管理账号', code: 'FORBIDDEN' } }
  }
  return { user }
}

/** 管理台里的用户行：公开信息 + 两个聚合数（库数、登录设备数） */
function adminView(user: UserRow) {
  const libraries = listLibraries().filter((l) => l.owner_user_id === user.id)
  return {
    ...toPublicUser(user),
    createdAt: user.created_at,
    lastLoginAt: user.last_login_at,
    libraryCount: libraries.length,
    deviceCount: listUserSessions(user.id).length,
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

export async function registerUserRoutes(app: FastifyInstance): Promise<void> {
  const typed = app.withTypeProvider<ZodTypeProvider>()

  typed.get('/api/users', async (request, reply) => {
    const guard = requireOwner(request)
    if (guard.error) return sendError(reply, guard.error.status, guard.error.message, guard.error.code)
    reply.header('Cache-Control', 'no-store')
    return { users: listUsers().map(adminView) }
  })

  typed.post('/api/users', { schema: { body: createBody } }, async (request, reply) => {
    const guard = requireOwner(request)
    if (guard.error) return sendError(reply, guard.error.status, guard.error.message, guard.error.code)
    try {
      const user = createUser({
        username: request.body.username,
        displayName: request.body.displayName,
        password: request.body.password,
        role: request.body.role,
      })
      return reply.code(201).send({ user: adminView(user) })
    } catch (err) {
      if (err instanceof UserNameTakenError) return sendError(reply, 409, err.message, 'USERNAME_TAKEN')
      // validateUsername / validatePassword 的中文文案可以原样给用户看
      return sendError(reply, 400, (err as Error).message, 'INVALID_USER')
    }
  })

  typed.patch('/api/users/:id', { schema: { params: idParams, body: patchBody } }, async (request, reply) => {
    const guard = requireOwner(request)
    if (guard.error) return sendError(reply, guard.error.status, guard.error.message, guard.error.code)
    const target = getUserById(request.params.id)
    if (!target) return sendError(reply, 404, '账号不存在', 'USER_NOT_FOUND')

    // 把最后一个超管降级 = 管理台从此进不去（bootstrapOwner 要重启才会修）。
    // 这里直接拒绝，比「允许但下一次启动悄悄改回来」清楚。
    if (request.body.role === 'member' && target.role === 'owner') {
      const owners = listUsers().filter((u) => u.role === 'owner')
      if (owners.length <= 1) {
        return sendError(reply, 409, '至少要保留一个超管，不能把最后一个超管降级', 'LAST_OWNER')
      }
    }

    try {
      if (request.body.password !== undefined) {
        setPassword(target.id, request.body.password)
        // 改口令必须让旧会话失效，否则「改口令」对已经登录的设备毫无作用。
        // 改的是自己 → 保留当前这一条，别把自己也踢出去。
        revokeUserSessions(
          target.id,
          target.id === guard.user.id ? (request.currentSessionHash ?? undefined) : undefined,
        )
      }
      const updated = updateUser(target.id, {
        displayName: request.body.displayName,
        role: request.body.role,
      })
      return { user: adminView(updated ?? target) }
    } catch (err) {
      return sendError(reply, 400, (err as Error).message, 'INVALID_USER')
    }
  })

  typed.get('/api/users/:id/libraries', { schema: { params: idParams } }, async (request, reply) => {
    const guard = requireOwner(request)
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

  typed.get('/api/users/:id/devices', { schema: { params: idParams } }, async (request, reply) => {
    const guard = requireOwner(request)
    if (guard.error) return sendError(reply, guard.error.status, guard.error.message, guard.error.code)
    const target = getUserById(request.params.id)
    if (!target) return sendError(reply, 404, '账号不存在', 'USER_NOT_FOUND')
    reply.header('Cache-Control', 'no-store')
    // current 标记按「发起请求的这台设备」算：超管看自己的设备列表时才有意义
    return { devices: devicesOf(target.id, request.currentSessionHash) }
  })

  typed.post(
    '/api/users/:id/devices/revoke',
    { schema: { params: idParams, body: z.object({ key: z.string().min(1).max(128) }) } },
    async (request, reply) => {
      const guard = requireOwner(request)
      if (guard.error) return sendError(reply, guard.error.status, guard.error.message, guard.error.code)
      const target = getUserById(request.params.id)
      if (!target) return sendError(reply, 404, '账号不存在', 'USER_NOT_FOUND')
      if (!revokeDeviceOf(target.id, request.body.key)) {
        return sendError(reply, 404, '这个设备已经不在了，刷新看看', 'DEVICE_NOT_FOUND')
      }
      return { devices: devicesOf(target.id, request.currentSessionHash) }
    },
  )
}
