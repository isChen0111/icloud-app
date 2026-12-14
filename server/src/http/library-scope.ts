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
import {
  enterLibraryScope,
  inRequestScope,
  libraryPathsOf,
  mountedLibraryPaths,
} from '../core/libraryRuntime.js'
import { getActiveLibrary, getLibraryById, listLibraryIdsOf, type LibraryRow } from '../db/libraries.js'
import type { UserRow } from '../core/registry/users.js'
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

/**
 * 人和某个库的关系。
 *
 * 只有两档：`owner`（自己的库，可读可写）与 `managed`（超管对别人的库，只能看元信息）。
 * 原来的 `member`（只读共享）删掉了——`library_members` 从来没有写入入口，是死分支。
 *
 * 本次迁移只产出 `owner`。`managed` 的判定要在「元信息接口与资产接口分流」做完之后才启用，
 * 否则超管能通过 `/api/assets?lib=N` 直接读到别人的照片。
 */
export type LibraryRole = 'owner' | 'managed'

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
 * 这个人对这个库是什么关系。
 *
 * 唯一判据是 `owner_user_id`。原来还有一份 `library_members` 投影，靠「建库时成对写」
 * 维持一致，漏一条就会出现「库是我的、列表里却没有」；现在只有一份事实源。
 *
 * 超管此刻返回 null（等同「不存在」）。`managed` 必须等读接口把「元信息」与「资产」
 * 分流之后才敢放开——在这里提前返回 `managed`，等于给超管开了读别人照片的直通车。
 */
function roleOnLibrary(library: LibraryRow, user: UserRow): LibraryRole | null {
  return library.owner_user_id === user.id ? 'owner' : null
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

  const visible = listLibraryIdsOf(user.id)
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
  const role = library ? roleOnLibrary(library, user) : null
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
 * @param opts.requireMount 是否要求「该库就是后台挂载库」，默认需要。
 *        切库、改库配置、删未激活的老库这几条要传 false —— 它们本来就作用在「还没挂载的库」上。
 */
export function canWrite(
  scope: LibraryScope,
  action: string,
  opts: { requireMount?: boolean } = {},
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
  const requireMount = opts.requireMount ?? true
  const mounted = mountedLibraryPaths().libraryId
  if (requireMount && mounted !== scope.library.id) {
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
 * 写操作的权限规则。
 *
 * 为什么做成「路径规则表」而不是在每个 handler 开头写一行 `canWrite(...)`：
 * 写路由有二十来条（assets / sync / import / clouddiff / migrate / scan / libraries / thumbnails…），
 * 逐个加等于赌「以后新增的路由记得加」。漏一条的后果是越权写入，而且不会报错。
 * 钩子里按规则默认拒绝，新增路由自动受保护；真需要放宽时必须来这张表里写一句。
 */
interface WriteRule {
  /** 403 文案里的动词（「不能**删除照片**」），让拒绝说清是哪件事 */
  action: string
  /** 是否要求「该库就是后台挂载库」。默认要求，见 canWrite 的注释 */
  requireMount: boolean
}

/**
 * 完全豁免的写路由（不碰任何库，或自己会校验归属）。
 *
 * - `/api/auth*`：iCloud 登录。它的库来自 **body.libraryId**，不是 URL；
 *   由 `routes/auth.ts` 自己核对归属。放进钩子会拿 cookie 里的库去判，
 *   在「刚建完库还没切过去就点绑定 iCloud」时误伤。
 * - `POST /api/libraries`（精确匹配）：建库。新库此刻还不属于任何人，
 *   没有「对哪个库做写操作」可言；建出来的库的归属由 handler 按请求身份写。
 * - `/api/session*`：应用账号登录/登出/设备列表。它们回答的是「你是谁」，
 *   而库作用域的前提正是「已经知道你是谁」——放进钩子会形成循环
 *   （未登录 → 作用域 401 → 永远调不到登录接口）。
 * - `/api/users*`：管理台。它管的是账号与聚合，不属于任何单个库；
 *   归属校验（只认 role=owner）在 handler 里，比库作用域更严格。
 */
function exemptWriteAction(method: string, pathOnly: string): string | null {
  if (pathOnly === '/api/auth' || pathOnly.startsWith('/api/auth/')) return 'iCloud 登录'
  if (method === 'POST' && pathOnly === '/api/libraries') return '新建照片库'
  if (pathOnly === '/api/session/login') return '登录'
  if (pathOnly === '/api/session/logout') return '登出'
  if (pathOnly.startsWith('/api/session/devices')) return '踢下线设备'
  if (pathOnly.startsWith('/api/users')) return '管理账号'
  return null
}

/**
 * 跳过库作用域解析的路径。
 *
 * 与 `exemptWriteAction` 不同：那个只放行**写**，读操作该不该按库判是另一件事。
 * 会话与管理接口的读也必须跳过——否则一个带着过期 `plib_lib` cookie 的远程设备
 * 会在 `GET /api/session` 上收到 401，前端连「去登录」都渲染不出来。
 */
function isScopeExempt(pathOnly: string): boolean {
  if (pathOnly === '/api/session' || pathOnly.startsWith('/api/session/')) return true
  if (pathOnly === '/api/users' || pathOnly.startsWith('/api/users/')) return true
  return false
}

/** 路径 → 规则。顺序敏感：更具体的放前面 */
const WRITE_RULES: Array<{ test: RegExp; rule: WriteRule }> = [
  { test: /^\/api\/assets(?:\/|$)/, rule: { action: '删除照片', requireMount: true } },
  { test: /^\/api\/librar(?:y|ies)\/\d+\/import(?:\/|$)/, rule: { action: '导入照片', requireMount: true } },
  { test: /^\/api\/librar(?:y|ies)\/\d+\/sync(?:\/|$)/, rule: { action: '同步 iCloud', requireMount: true } },
  // 切库：它就是「把挂载库改成它」的动作本身，要求「已经是挂载库」是循环条件。
  // 但仍必须是该库 owner —— 别人不能把你正看着的库切成他的库。
  { test: /^\/api\/libraries\/\d+\/active$/, rule: { action: '切换照片库', requireMount: false } },
  // 改配置 / 删库：不要求挂载。删一个没激活的老库是正常操作，要求先切过去只会多一步
  { test: /^\/api\/libraries\/\d+$/, rule: { action: '修改或删除照片库', requireMount: false } },
  { test: /^\/api\/clouddiff(?:\/|$)/, rule: { action: '执行云端对齐', requireMount: true } },
  { test: /^\/api\/migrate(?:\/|$)/, rule: { action: '迁移视频', requireMount: true } },
  { test: /^\/api\/scan(?:\/|$)/, rule: { action: '扫描照片库', requireMount: true } },
  { test: /^\/api\/thumb-cache(?:\/|$)/, rule: { action: '维护缩略图缓存', requireMount: true } },
  { test: /^\/api\/thumbnails(?:\/|$)/, rule: { action: '维护缩略图', requireMount: true } },
  // cancel-all 是全局任务总线，不针对某个库；仍要 owner（别让只读成员去停别人的同步）
  { test: /^\/api\/tasks(?:\/|$)/, rule: { action: '叫停后台任务', requireMount: false } },
]

/** 解析一次写请求对应的规则；返回 null = 读操作或豁免路径（审计与拦截共用这一份判断） */
export function resolveWriteRule(
  method: string,
  url: string,
): { action: string; requireMount: boolean; exempt: boolean } | null {
  const m = method.toUpperCase()
  if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') return null
  const pathOnly = url.split('?')[0]!
  const exemptAction = exemptWriteAction(m, pathOnly)
  if (exemptAction !== null) return { action: exemptAction, requireMount: false, exempt: true }
  const matched = WRITE_RULES.find((r) => r.test.test(pathOnly))
  const rule = matched?.rule ?? { action: '修改照片库', requireMount: true }
  return { ...rule, exempt: false }
}

/**
 * 判定这次写请求是否放行。返回 null = 放行。
 *
 * 默认拒绝：没匹配到规则也按「修改照片库 + 要求挂载」处理。
 * 宁可将来某条新写路由被误拦（用户看到一句明确的 409，开发者来表里加一行），
 * 也不要它默默可写。
 */
export function checkWrite(
  request: FastifyRequest,
  scope: LibraryScope | null,
): { status: 403 | 409; code: string; message: string } | null {
  const rule = resolveWriteRule(request.method, request.url)
  if (!rule || rule.exempt) return null

  if (!scope) {
    return {
      status: 409,
      code: 'NO_LIBRARY_SCOPE',
      message: `当前没有可操作的照片库，无法${rule.action}`,
    }
  }
  const verdict = canWrite(scope, rule.action, { requireMount: rule.requireMount })
  return verdict.ok ? null : verdict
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
    // 会话与管理接口不属于任何照片库：跳过作用域解析（理由见 isScopeExempt）。
    // 放在钩子最前面，避免这些路径被 cookie 里的库带着一起判。
    if (isScopeExempt(request.url.split('?')[0]!)) {
      request.libraryScope = null
      return
    }
    const result = resolveLibraryScope(request)
    if (result === null) {
      request.libraryScope = null
      // 无库时读操作照常放行（前端要读 stats 才能显示首次引导），写操作一律拒：
      // 没有库就没有「写到哪」的答案。例外见 isExemptWrite（登录、建库）。
      const noScope = checkWrite(request, null)
      if (noScope) return reply.code(noScope.status).send({ error: noScope.message, code: noScope.code })
      return
    }
    if (!result.ok) {
      log.warn(
        `[scope] 拒绝 ${request.method} ${request.url} → ${result.status} ${result.code}：${result.message}`,
      )
      return reply.code(result.status).send({ error: result.message, code: result.code })
    }

    request.libraryScope = { library: result.library, paths: result.paths, role: result.role }
    // 进入该库的作用域：之后 handler 里所有 libraryPaths() / getDb() 都指向这个库，
    // 不依赖「模块当前库」这个全局状态（后台任务才用它）。
    enterLibraryScope(result.paths)
    rememberLibrary(request, reply, result.library.id)

    // 写操作默认拒绝（规则见 WRITE_RULES）：在这里拦而不是进 handler 再判，
    // 是因为 handler 里有几十条分支，漏判一次就是一次越权写入，而且不会报错。
    const denied = checkWrite(request, request.libraryScope)
    if (denied) {
      log.warn(
        `[scope] 拒绝写 ${request.method} ${request.url} → ${denied.status} ${denied.code}：${denied.message}`,
      )
      return reply.code(denied.status).send({ error: denied.message, code: denied.code })
    }
  })
}

/** 是否已在请求作用域内（启动自检与测试用：正常请求期必须为 true） */
export { inRequestScope }
