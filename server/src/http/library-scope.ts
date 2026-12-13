/**
 * 库作用域与权限矩阵（阶段 3.5-B 第 1 项）
 *
 * 这个文件只回答两个问题，且**必须在同一个地方回答**：
 *   ① 这次请求说的是哪个库？（`?lib=` → cookie → 用户可见库里的激活库 → 第一个可见库）
 *   ② 这个人能不能读它、能不能写它？（权限矩阵）
 *
 * 为什么两件事必须在一起：分开做就会出现「取库时用 A 套规则、判权限时用 B 套规则」，
 * 典型后果是**越权读取**——`?lib=3` 取到了库 3，权限那步却按 cookie 里的库 1 去判，
 * 于是用户看到了不属于他的照片。库与权限必须从同一次解析里出来。
 *
 * 权限矩阵（本版口径）：
 *   - 读：是成员即可（owner / member 都行）
 *   - 写：必须是该库 owner，**且该库就是后台当前挂载的库**
 *   - 「删云端」不是普通写：额外要求本机校验通过（P0-1 的 verifyLocal，单独一层）
 *
 * 为什么写操作要多一个「必须是挂载库」的条件：扫描、同步、导入、迁移都是**全局单队列、
 * 绑在一个库上**的（`core/jobs.ts` 的优先级表也是全局的）。允许对未挂载的库发起写操作，
 * 只会得到两种结果——要么后台把任务挂错库，要么任务静默不执行而接口回了成功。
 * 两种都比明确拒绝更糟，所以这里直接回 409 并告诉前端「先切到该库」。
 */
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { currentUserOf } from './session.js'
import { enterLibraryScope, inRequestScope, libraryPathsOf, mountedLibraryPaths } from '../core/libraryRuntime.js'
import { getActiveLibrary, getLibraryById, type LibraryRow } from '../db/libraries.js'
import { libraryRole, listLibraryIdsForUser, type LibraryRole } from '../core/registry/members.js'
import type { LibraryPaths } from '../core/libraryRuntime.js'
import { createLogger } from '../core/logger.js'

const log = createLogger('scope')

/**
 * 「上次看的库」cookie。
 *
 * 不叫 `last_library_id`（计划里的旧名）：cookie 名是外部可见契约，一律 `plib_` 前缀，
 * 避免和将来同机其他服务撞名。不设 HttpOnly——前端切库时会读它做本地状态对齐，
 * 且它不是凭据（真正的会话在 `SESSION_COOKIE` 里，HttpOnly）。
 */
export const LIBRARY_COOKIE = 'plib_lib'

export interface LibraryScope {
  library: LibraryRow
  paths: LibraryPaths
  role: LibraryRole
}

export type ScopeFailure = {
  ok: false
  status: 401 | 403 | 404 | 409
  code: string
  message: string
}

export type ScopeResult = ({ ok: true } & LibraryScope) | ScopeFailure

declare module 'fastify' {
  interface FastifyRequest {
    /** 本次请求解析出的库作用域；null = 没有指定、也没有可见库（首次引导窗口） */
    libraryScope: LibraryScope | null
  }
}

/** 从 cookie 里取上次的库 id（非法值当没有，不要让一个脏 cookie 打断所有请求） */
function libraryIdFromCookie(request: FastifyRequest): number | null {
  const raw = request.cookies?.[LIBRARY_COOKIE]
  if (!raw) return null
  const id = Number(raw)
  return Number.isInteger(id) && id > 0 ? id : null
}

/**
 * 从路径里取库 id：`/api/library/:id/...`、`/api/libraries/:id/...`。
 *
 * 这类路由的库是**路径的一部分**，语义比 `?lib=` 更强（前端明确在操作某个库），
 * 所以优先级最高。
 *
 * 为什么按 URL 前缀而不是读 `request.params.id`：`/api/assets/:id`、`/api/thumb/:id` 里的
 * `:id` 是**资产 id**，直接拿 params 会把「资产 7」当成「库 7」——取错库比取不到库危险得多。
 */
function libraryIdFromParams(request: FastifyRequest): number | null {
  const m = /^\/api\/librar(?:y|ies)\/(\d+)(?:[/?#]|$)/.exec(request.url)
  if (!m) return null
  const id = Number(m[1])
  return Number.isInteger(id) && id > 0 ? id : null
}

function libraryIdFromQuery(request: FastifyRequest): number | null {
  const query = request.query as Record<string, unknown> | undefined
  const id = Number(query?.lib)
  return Number.isInteger(id) && id > 0 ? id : null
}

/**
 * 解析本次请求的库作用域。
 *
 * 返回 `null` 表示「不指定库」——没有任何可见库（首次引导），调用方继续走无库路径。
 * 这与「失败」必须分开：无库是正常状态（用户还没建库），403/404 才是异常。
 */
export function resolveLibraryScope(request: FastifyRequest): ScopeResult | null {
  const user = currentUserOf(request)
  // 未登录：只能看「本机默认库」——回环已被 session 钩子自动签发，走到这里说明是远程无凭据
  const candidates: number[] = []
  const explicit = libraryIdFromParams(request) ?? libraryIdFromQuery(request) ?? libraryIdFromCookie(request)
  if (explicit !== null) candidates.push(explicit)

  if (!user) {
    // 没有身份就只能读，且只在明确指定时才会走到下面；这里直接判 401，避免匿名拿到任何库
    if (explicit === null) return null
    return { ok: false, status: 401, code: 'UNAUTHENTICATED', message: '请先登录' }
  }

  const visible = listLibraryIdsForUser(user.id)
  if (candidates.length === 0) {
    // 未指定：优先该用户可见的「激活库」，其次他可见的第一个库
    const active = getActiveLibrary()
    if (active && visible.includes(active.id)) candidates.push(active.id)
    else if (visible.length > 0) candidates.push(visible[0]!)
    else return null
  }

  const id = candidates[0]!
  const library = getLibraryById(id)
  // 库不存在与无权访问**故意不区分**：区分等于提供一个「哪些库 id 存在」的探测器
  //
  // 归属兜底：`library_members` 里没有行、但 `owner_user_id` 是他 → 仍按 owner 放行。
  // 两者本该成对写（createLibrary / adoptOrphanLibraries 都一起写），兜底是给
  // 「手工改过库、或某个将来新增的写库路径漏了一条」留的活路——
  // 归属是硬事实（删库、审计都认它），可见表只是它的投影，投影缺了不该把主人锁在门外。
  const role = library
    ? (libraryRole(id, user.id) ?? (library.owner_user_id === user.id ? 'owner' : null))
    : null
  if (!library || !role) {
    return { ok: false, status: 404, code: 'LIBRARY_NOT_FOUND', message: '照片库不存在或无权访问' }
  }

  return { ok: true, library, paths: libraryPathsOf(library), role }
}

/**
 * 权限：能不能写。
 *
 * @param action 用于文案与审计的人话动词（「删除照片」「切换库」），让 403 能直接说清
 *               是「这不是你的库」还是「请先切到该库」，而不是笼统的「无权限」。
 */
export function canWrite(
  scope: LibraryScope,
  action: string,
): { ok: true } | { ok: false; status: 403 | 409; code: string; message: string } {
  if (scope.role !== 'owner') {
    return {
      ok: false,
      status: 403,
      code: 'LIBRARY_READONLY',
      message: `你对照片库「${scope.library.name}」只有只读权限，不能${action}`,
    }
  }
  // 注意用 mountedLibraryPaths() 而不是 libraryPaths()：请求期内后者就是作用域自己，
  // 比较必然相等，这条护栏会退化成空判断（见 core/libraryRuntime.ts 的注释）
  const mounted = mountedLibraryPaths().libraryId
  if (mounted !== scope.library.id) {
    return {
      ok: false,
      status: 409,
      code: 'LIBRARY_NOT_MOUNTED',
      message: `「${scope.library.name}」当前未激活，${action}前请先切换到该库`,
    }
  }
  return { ok: true }
}

/** 路由里取作用域的简写：没解析到就按「无库」处理（调用方自己决定是 400 还是空结果） */
export function scopeOf(request: FastifyRequest): LibraryScope | null {
  return request.libraryScope ?? null
}

/**
 * 把用户「上次看的库」写进 cookie。
 *
 * 时机：请求里带了显式库、且身份校验通过。这样前端只在**部分**接口带 `?lib=`
 * （现状就是如此：缩略图带、assets 不带）时，其余接口也能自动跟随到同一个库，
 * 不需要先把前端全部改一遍。阶段 4 前端统一带参后这条会自动变成幂等。
 *
 * 为什么不 HttpOnly：前端切库后要读它做本地状态对齐；它不是凭据（会话在 SESSION_COOKIE）。
 */
function rememberLibrary(
  request: FastifyRequest,
  reply: import('fastify').FastifyReply,
  libraryId: number,
): void {
  if (libraryIdFromCookie(request) === libraryId) return
  reply.setCookie(LIBRARY_COOKIE, String(libraryId), {
    path: '/',
    httpOnly: false,
    sameSite: 'lax',
    secure: false,
    maxAge: 60 * 60 * 24 * 365,
  })
}

/**
 * 注册作用域钩子。
 *
 * 顺序：必须排在 `registerSession` **之后**（要用 currentUser），排在所有业务路由**之前**。
 * 失败即短路（401/403/404），不让请求进到 handler 里再判——handler 里判是「先查再说」，
 * 一旦某条分支忘了判，越权就静默发生了。
 */
export async function registerLibraryScope(app: FastifyInstance): Promise<void> {
  app.decorateRequest('libraryScope', null)

  app.addHook('onRequest', async (request, reply) => {
    const result = resolveLibraryScope(request)
    if (result === null) {
      request.libraryScope = null
      return
    }
    if (!result.ok) {
      log.warn(`[scope] 拒绝 ${request.method} ${request.url} → ${result.status} ${result.code}：${result.message}`)
      return reply.code(result.status).send({ error: result.message, code: result.code })
    }

    request.libraryScope = { library: result.library, paths: result.paths, role: result.role }
    // 进入该库的作用域：之后 handler 里所有 libraryPaths() / getDb() 都指向这个库，
    // 不依赖「模块当前库」这个全局状态（后台任务才用它）。
    enterLibraryScope(result.paths)
    rememberLibrary(request, reply, result.library.id)
  })
}

/** 是否已在请求作用域内（启动自检与测试用：正常请求期必须为 true） */
export { inRequestScope }

