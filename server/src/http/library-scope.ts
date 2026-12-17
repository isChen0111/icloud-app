/**
 * 库作用域与权限矩阵（阶段 3.5-B 第 1 项；S3 补齐 managed 档）
 *
 * 这个文件只回答两个问题，且**必须在同一个地方回答**：
 *   ① 这次请求说的是哪个库？（路径里的库 id → `?lib=` → cookie → 可见库里的激活库 → 第一个可见库）
 *   ② 这个人能不能读它、能不能写它？（权限矩阵）
 *
 * 为什么两件事必须在一起：分开做就会出现「取库时用 A 套规则、判权限时用 B 套规则」，
 * 典型后果是**越权读取**——`?lib=3` 取到了库 3，权限那步却按 cookie 里的库 1 去判，
 * 于是用户看到了不属于他的照片。库与权限必须从同一次解析里出来。
 *
 * 权限矩阵（S3 定稿，两档关系）：
 *
 *   | 关系      | 谁                    | 读内容 | 写 | 元信息 |
 *   |-----------|-----------------------|--------|----|--------|
 *   | `owner`   | `owner_user_id` 是本人 | ✅     | ✅ | ✅     |
 *   | `managed` | 超管 + 别人名下的库    | ❌     | ❌ | ✅（走 /api/users） |
 *   | null      | 其余所有人            | ❌     | ❌ | ❌     |
 *
 * 三件事必须一起成立，缺一条都会漏：
 *
 *   ① **`managed` 不进请求作用域**。`enterLibraryScope()` 一调，handler 里的 `getDb()`
 *      与 `libraryPaths()` 就指向别人的库，`GET /api/assets?lib=N` 直接能读到别人的照片。
 *      所以 managed 只解析出「库行 + 关系」用于判定，上下文一动不动。
 *   ② **`managed` 不写 `plib_lib` cookie**。cookie 是「上次看哪个库」的提示，不是凭据；
 *      写入 managed 库会让超管之后每一条不带 `?lib=` 的请求都撞在别人的库上。
 *   ③ **写必须 owner 且该库就是挂载库**。扫描、同步、导入、迁移都是全局单队列、
 *      绑在一个库上的（`core/jobs.ts` 的优先级表也是全局的）。允许对未挂载的库发起写，
 *      只会得到「任务挂错库」或「接口回成功但任务没跑」两种结果，都比明确拒绝更糟。
 *
 * 为什么 `managed` 也要有这一档，而不是让超管干脆看不到别人的库：
 * 他**必须**看得见——管理台里就要列别人的库。若作用域一律回 404「照片库不存在」，
 * 超管在管理台点进某个库看到的却是「不存在」，文案就是假的。managed 存在的意义是
 * 让拒绝说真话（「这是别人的库」而不是「没这个库」），并给 S4 的「超管代删库」留判定基础。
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
 */
export type LibraryRole = 'owner' | 'managed'

export interface LibraryScope {
  library: LibraryRow
  paths: LibraryPaths
  role: LibraryRole
}

/** 有身份但对该库无任何关系（普通用户看别人的库）。与「库不存在」共用 404，不泄漏存在性 */
export type ScopeFailure = {
  ok: false
  status: 401 | 403 | 404 | 409
  code: string
  message: string
}

export type ScopeResult = ({ ok: true } & LibraryScope) | ScopeFailure

declare module 'fastify' {
  interface FastifyRequest {
    /**
     * 本次请求解析出的库作用域；null = 没有指定、也没有可见库（还没建库）。
     *
     * `role: 'managed'` 时**上下文没有切过去**（见文件头第 ① 条）：
     * 这个字段只用于判定与文案，handler 里的 `libraryPaths()` / `getDb()` 仍在挂载库上。
     */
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
 * 唯一判据是 `owner_user_id` + `is_super`。原来还有一份 `library_members` 投影，
 * 靠「建库时成对写」维持一致，漏一条就会出现「库是我的、列表里却没有」；现在只有一份事实源。
 *
 * 超管对别人的库是 `managed` 而不是 `owner`：他有管理权（元信息、代删库），
 * 但没有浏览权（照片墙、文件名）。这两件事在同一个字段上区分，靠的就是这一行。
 */
export function roleOnLibrary(library: LibraryRow, user: UserRow): LibraryRole | null {
  if (library.owner_user_id === user.id) return 'owner'
  if (user.is_super === 1) return 'managed'
  return null
}

/**
 * 解析本次请求的库作用域。
 *
 * 返回 `null` 表示「不指定库」——没有任何可见库（还没建库），调用方继续走无库路径。
 * 这与「失败」必须分开：无库是正常状态（用户还没建库），403/404 才是异常。
 *
 * ⚠️ 返回 `role: 'managed'` 时**调用方不许 enterLibraryScope**（见 registerLibraryScope）。
 */
export function resolveLibraryScope(request: FastifyRequest): ScopeResult | null {
  const user = currentUserOf(request)
  if (!user) {
    // 没有身份就一律 401，避免匿名拿到任何库
    if (libraryIdFromParams(request) ?? libraryIdFromQuery(request) ?? libraryIdFromCookie(request)) {
      return { ok: false, status: 401, code: 'UNAUTHENTICATED', message: '请先登录' }
    }
    return null
  }

  // 硬指定（路径 / 查询串）与软提示（cookie）必须分开处理，理由见下面 cookie 分支
  const explicit = libraryIdFromParams(request) ?? libraryIdFromQuery(request)
  const visible = listLibraryIdsOf(user.id)

  /**
   * 解析目标库 id。
   *
   * 三档优先级：硬指定 > cookie（且 cookie 里那个库必须是自己的）> 激活库 > 第一个自己的库。
   *
   * 为什么要校验 cookie 里的库：`plib_lib` 是「上次看哪个库」的提示，浏览器里会留一年。
   * 换了账号登录、或库被别人转走之后，这条 cookie 就指向一个**不属于当前用户**的库。
   * 若照旧采信，用户一进主界面就撞在别人的库上——轻则 403 满屏红条，重则（S3 之前）
   * 落进 `roleOnLibrary` 返回 null 的 404，连库列表都打不开。cookie 只是提示，不该有这个权力。
   */
  let id: number | null = explicit
  if (id === null) {
    const fromCookie = libraryIdFromCookie(request)
    if (fromCookie !== null) {
      const lib = getLibraryById(fromCookie)
      // 只接受自己名下的库；别人的库（含超管的 managed）一律当没这条 cookie
      if (lib && lib.owner_user_id === user.id) id = lib.id
    }
  }
  if (id === null) {
    // 未指定：优先该用户可见的「激活库」，其次他可见的第一个库
    const active = getActiveLibrary()
    if (active && visible.includes(active.id)) id = active.id
    else if (visible.length > 0) id = visible[0]!
    else return null
  }

  const library = getLibraryById(id)
  // 库不存在与「无任何关系」**故意不区分**：区分等于提供一个「哪些库 id 存在」的探测器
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
    // managed 与 null 走**不同的码**：managed 是「这是别人的库」（超管在管理台可能点到），
    // null 是「你压根没这个库」。文案分开，S4 的「超管代删」才有判定基础。
    return scope.role === 'managed'
      ? {
          ok: false,
          status: 403,
          code: 'LIBRARY_MANAGED_ONLY',
          message: `「${scope.library.name}」不属于你，只能查看信息，不能${action}`,
        }
      : {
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

/**
 * 权限：能不能读这个库的**内容**（照片、缩略图、视频流、搜索结果、统计）。
 *
 * 单独一个函数而不是复用 canWrite：读不要求挂载（可以看非激活库的已有缩略图缓存），
 * 但同样只有 owner 能读。managed 只能读元信息，而那类接口走 `/api/users`，
 * 根本不经过库作用域——所以这里一律拒。
 *
 * 这是 S3 真正的安全边界：`enterLibraryScope` 只在 owner 分支发生，
 * 但即使将来有人在 managed 分支补了 enter，这道闸也会先拦住。
 */
export function canRead(
  scope: LibraryScope,
  action: string,
): { ok: true } | { ok: false; status: 403; code: string; message: string } {
  if (scope.role === 'owner') return { ok: true }
  return scope.role === 'managed'
    ? {
        ok: false,
        status: 403,
        code: 'LIBRARY_MANAGED_ONLY',
        message: `「${scope.library.name}」不属于你，只能查看信息，不能${action}`,
      }
    : {
        ok: false,
        status: 403,
        code: 'LIBRARY_READONLY',
        message: `你无权浏览「${scope.library.name}」`,
      }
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
 * 读接口的权限规则（S3 新增）。
 *
 * 与 WRITE_RULES 同一套思路：默认拒绝，路径表里写「放行条件」。区别是读操作量大
 * （一天几万次），不能像写那样只要登录就过——`GET /api/assets?lib=3` 就是那条
 * 「超管读别人照片」的直通车，必须在钩子里拦住，而不是靠某个 handler 记得判。
 *
 * 判据是 `canRead`：只有 `owner` 放行。`managed` 读不到任何内容，
 * 元信息类接口走 `/api/users/:id/libraries`（不经库作用域，权限在 handler 里认 is_super）。
 *
 * 仅明确列出的非库接口免于读权限判断；其他 API 读请求默认要求 owner。
 * `/api/stats` 在无库时由 handler 返回零值快照，作为唯一的无库安全读例外。
 */
interface ReadRule {
  /** 403 文案里的动词（「不能**浏览照片**」） */
  action: string
}

/**
 * 按库授权的读路径。未命中具体规则的 `/api/*` 读请求也默认要求 owner，
 * 避免新增接口忘记登记时悄悄落入放行分支。明确不属于库内容的少数接口由
 * READ_EXEMPTIONS 单独列出；静态资源不在 `/api/` 下，不受此规则影响。
 */
const READ_RULES: Array<{ test: RegExp; rule: ReadRule }> = [
  { test: /^\/api\/assets(?:\/|$)/, rule: { action: '浏览照片' } },
  { test: /^\/api\/thumb\/\d+(?:\/|$)/, rule: { action: '查看缩略图' } },
  { test: /^\/api\/video\/\d+(?:\/|$)/, rule: { action: '播放视频' } },
  { test: /^\/api\/search(?:\/|$)/, rule: { action: '搜索照片' } },
  { test: /^\/api\/dates(?:\/|$)/, rule: { action: '查看照片日期' } },
  { test: /^\/api\/stats(?:\/|$)/, rule: { action: '查看照片库统计' } },
  { test: /^\/api\/duplicates(?:\/|$)/, rule: { action: '查看重复照片' } },
  { test: /^\/api\/clouddiff\/items(?:\/|$)/, rule: { action: '查看云端对齐清单' } },
  { test: /^\/api\/clouddiff\/ids(?:\/|$)/, rule: { action: '查看云端对齐清单' } },
  { test: /^\/api\/migrate\/candidates(?:\/|$)/, rule: { action: '查看待迁移视频' } },
  { test: /^\/api\/migrate\/verdicts(?:\/|$)/, rule: { action: '查看迁移结论' } },
  { test: /^\/api\/thumbnails\/failed(?:\/|$)/, rule: { action: '查看缩略图失败清单' } },
  // 缓存治理的统计也按库算（`detailCacheStats()` 读 libraryPaths().cacheDir）。
  // managed 不切上下文，它读到的会是超管**自己**那个库的数字——不泄漏，但答非所问。
  // 登记进来让 managed 得到一句真话，而不是一个看着像答案的错数。
  { test: /^\/api\/thumb-cache(?:\/|$)/, rule: { action: '查看缓存占用' } },
  // 同步状态（GET /api/library/:id/sync）：`syncState` 是全局单例，
  // 里面的 message 会带 icloudpd 输出（含 Apple ID 与失败原因）。
  // managed 看不到别人的库，就不该看到它的同步日志。
  { test: /^\/api\/librar(?:y|ies)\/\d+\/sync(?:\/|$)/, rule: { action: '查看同步进度' } },
  // 同一类问题：云端对比与视频迁移的进度也是**全局单例**，不随作用域切换。
  // managed 请求不 enterLibraryScope，所以这两个接口照旧读到那唯一的单例——
  // 若此刻是别人的库在跑任务，读到的就是别人库的进度。
  // 危害程度不同：clouddiff 的 message 带 icloudpd 原始输出（邮箱、错误码），
  // migrate 的 `current` 直接就是**正在搬的文件名**（migrate/index.ts:510）。
  { test: /^\/api\/clouddiff\/state(?:\/|$)/, rule: { action: '查看云端对比进度' } },
  { test: /^\/api\/migrate\/state(?:\/|$)/, rule: { action: '查看视频迁移进度' } },
  // 导入进度同样是单例。这一条现在其实已被 handler 的「必须是激活库」挡住（409），
  // 但那是一句关于激活状态的判断，不是权限判断；哪天那个前置校验放宽，
  // 这里就会变成直通车。登记进来是低成本的双保险。
  { test: /^\/api\/librar(?:y|ies)\/\d+\/import(?:\/|$)/, rule: { action: '查看导入进度' } },
]

/** 不属于库内容、且由接口自身权限/数据范围保护的读取路径 */
const READ_EXEMPTIONS: RegExp[] = [
  /^\/api\/(?:session|users)(?:\/|$)/,
  /^\/api\/env$/,
  /^\/api\/auth$/,
  /^\/api\/libraries$/,
]

const DEFAULT_READ_RULE: ReadRule = { action: '访问照片库内容' }

/** 解析读请求规则；null 仅表示明确豁免或非 API 路径 */
export function resolveReadRule(url: string): ReadRule | null {
  const pathOnly = url.split('?')[0]!
  const explicit = READ_RULES.find((r) => r.test.test(pathOnly))?.rule
  if (explicit) return explicit
  if (READ_EXEMPTIONS.some((test) => test.test(pathOnly))) return null
  return pathOnly.startsWith('/api/') ? DEFAULT_READ_RULE : null
}

/**
 * 「没有库」时仍然允许的读接口。
 *
 * 目前只有 `/api/stats`：它的 handler 在无作用域时**直接回零值快照**，不碰任何库
 * （见 `routes/stats.ts` 开头那条短路）。放开它是因为前端一启动就轮询 stats，
 * 若这里回 409，零库账号会一路把任务 store 打成「后端离线」。
 *
 * **只放这种「handler 自己保证不读库」的接口**，不要因为「前端调得勤」就往里加。
 */
const NO_SCOPE_SAFE_READ = /^\/api\/stats$/

/**
 * 「这个人没有任何库」时的读闸。
 *
 * 为什么必须有这道：`resolveLibraryScope` 返回 null（没有任何可见库）时，
 * 钩子把 `libraryScope` 置 null 就放行了——但 handler 里的 `getDb()` /
 * `libraryPaths()` 是 Proxy，退回到**挂载库**，而挂载库是全局单例，可能是别人的库。
 * 实测（`http/zero-lib.test.ts`）：刚建好、还没分库的账号 `GET /api/assets`
 * 回 200，读到的是当前挂载库的照片。这是 S3 只补了「认人」没补「无库」留下的口子。
 *
 * 口径与写闸对称：没有库就没有「读哪个库」的答案，一律 409 说真话。
 */
export function checkReadWithoutScope(
  request: FastifyRequest,
): { status: 409; code: string; message: string } | null {
  if (request.method !== 'GET' && request.method !== 'HEAD') return null
  const pathOnly = request.url.split('?')[0]!
  if (NO_SCOPE_SAFE_READ.test(pathOnly)) return null
  const rule = resolveReadRule(request.url)
  if (!rule) return null
  return {
    status: 409,
    code: 'NO_LIBRARY_SCOPE',
    message: `你名下还没有照片库，无法${rule.action}`,
  }
}

/**
 * 判定这次读请求是否放行。返回 null = 放行。
 *
 * 只在**解析出作用域**时被调用（无库时不拦，见上）。
 */
export function checkRead(
  request: FastifyRequest,
  scope: LibraryScope | null,
): { status: 403; code: string; message: string } | null {
  if (request.method !== 'GET' && request.method !== 'HEAD') return null
  const rule = resolveReadRule(request.url)
  if (!rule) return null
  if (!scope) return null
  const verdict = canRead(scope, rule.action)
  return verdict.ok ? null : verdict
}

/**
 * 完全豁免的写路由（不碰任何库，或自己会校验归属）。
 *
 * - `/api/auth*`：iCloud 登录。它的库来自 **body.libraryId**，不是 URL；
 *   由 `routes/auth.ts` 自己核对归属。放进钩子会拿 cookie 里的库去判，
 *   在「刚建完库还没切过去就点绑定 iCloud」时误伤。
 * - `POST /api/libraries`（精确匹配）：建库。新库此刻还不属于任何人，
 *   没有「对哪个库做写操作」可言；建出来的库的归属由 handler 按请求身份写。
 * - `/api/session*`：应用账号登录/登出/改密码。它们回答的是「你是谁」，
 *   而库作用域的前提正是「已经知道你是谁」——放进钩子会形成循环
 *   （未登录 → 作用域 401 → 永远调不到登录接口）。
 * - `/api/users*`：管理台。它管的是账号与聚合，不属于任何单个库；
 *   权限校验（只认 `is_super = 1`）在 handler 里，比库作用域更严格。
 *
 * **这张表同时喂给两条链路**：写闸（`checkWrite`）与审计（`http/audit.ts` 在
 * `onResponse` 里独立调 `resolveWriteRule`）。两处的「跳过」不是一回事——
 * `/api/session*` 与 `/api/users*` 在写闸那边根本没被问到，因为它们先被
 * `isScopeExempt` 整段跳过了；但审计不认豁免表，它只看这张表：
 * **没登记 = 落进默认分支 = 日志里记成「修改照片库」。**
 * 所以新增一条「不碰库的写」时，即使权限上不需要它，也要在这里登记一次，
 * 否则只会在日志里看到一句假的「修改照片库」。
 */
function exemptWriteAction(method: string, pathOnly: string): string | null {
  if (pathOnly === '/api/auth' || pathOnly.startsWith('/api/auth/')) return 'iCloud 登录'
  if (method === 'POST' && pathOnly === '/api/libraries') return '新建照片库'
  // 转移库归属（S6）：**注册表写操作**，不读也不写任何库内容与磁盘文件，只改
  // `libraries.owner_user_id`。它必须能被超管作用在「不属于自己」的库上，而 `canWrite`
  // 对 managed 一律 403（S3 的死线是**读内容**，不是这条登记性写）。
  // 权限改由 handler 的 `requireSuper()` 判——比作用域里的 owner 更严格，且不进作用域、
  // 不写 cookie，所以不存在「转完自己的界面落到别人库上」。
  if (method === 'POST' && /^\/api\/libraries\/\d+\/transfer$/.test(pathOnly)) return '转移照片库'
  if (pathOnly === '/api/session/login') return '登录'
  // 首次设置页创建唯一超管（只在 `users` 表为空时可用，见 `createInitialSuper`）。
  // 它和登录一样不读也不写任何照片库。登记在这里**不影响权限**——`/api/session/*`
  // 早就被 `isScopeExempt` 整段放行了——只影响审计文案：不登记就会走默认分支，
  // 日志里把「装好这个家的第一个管理员」记成「修改照片库」。
  if (method === 'POST' && pathOnly === '/api/session/setup') return '首次设置管理员'
  if (pathOnly === '/api/session/logout') return '登出'
  if (pathOnly === '/api/session/password') return '修改密码'
  if (pathOnly.startsWith('/api/users')) return '管理账号'
  return null
}

/**
 * 跳过库作用域解析的路径。
 *
 * 与 `exemptWriteAction` 不同：那个只放行**写**，读操作该不该按库判是另一件事。
 * 会话与管理接口的读也必须跳过——否则一个带着过期 `plib_lib` cookie 的远程设备
 * 会在 `GET /api/session` 上收到 401，前端连「去登录」都渲染不出来。
 *
 * **它比 `exemptWriteAction` 先命中**：钩子第一行就是查这张表，命中即整段跳过，
 * 读写都不解析、也不进作用域。所以对 `/api/session/*` 与 `/api/users/*` 来说，
 * 写闸根本没被问到——`exemptWriteAction` 里那几条 session 分支只服务审计文案。
 * 反过来说：**从这里移出任何一条路径，等于把它立刻交给写闸的默认分支**
 * （`{ action: '修改照片库', requireMount: true }`），登录与首启会当场变成
 * 「请先切换到该库」，全新安装直接走不下去。要动这张表，先看 `library-scope.test.ts`
 * 里那组「首启设置 / 会话三件套在未登录时仍可用」的用例。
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
  /**
   * 改单库同步参数 / 详情缓存天数（`PATCH /api/libraries/:id/config`）。
   *
   * 必须单独登记：下面那条 `^\/api\/libraries\/\d+$` 的 `$` 只匹配库本身，
   * `:id/config` 会落进「未知路径 = 修改照片库 + 要求挂载」的默认分支——
   * 于是「在非激活库上把详情缓存改成 30 天」被 409 拦成「请先切换到该库」。
   * 而 `LibsTab` 的缓存面板对**每张**库卡片都渲染，这是用户点得到的日常操作。
   * 改配置只写 meta.db 一行，不碰该库的磁盘与任务单例，与挂载点无关。
   */
  { test: /^\/api\/libraries\/\d+\/config$/, rule: { action: '修改照片库配置', requireMount: false } },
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
 * 为什么不 HttpOnly：前端切库后要读它做本地状态对齐；它不是凭据（会话在 SESSION_COOKIE）。
 */
export function setLibraryCookie(reply: import('fastify').FastifyReply, libraryId: number): void {
  reply.setCookie(LIBRARY_COOKIE, String(libraryId), {
    path: '/',
    httpOnly: false,
    sameSite: 'lax',
    secure: false,
    maxAge: 60 * 60 * 24 * 365,
  })
}

function rememberLibrary(
  request: FastifyRequest,
  reply: import('fastify').FastifyReply,
  libraryId: number,
): void {
  if (libraryIdFromCookie(request) === libraryId) return
  setLibraryCookie(reply, libraryId)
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
    const pathOnly = request.url.split('?')[0]!
    // 只处理 /api/*：前端静态页面与资源（/、/index.html、/assets/*.js 等）不属于任何库。
    // 少了这一行，浏览器在 127.0.0.1 上残留的 plib_lib cookie（cookie 按域名共享、不区分端口，
    // 开发版 8899 与绿色包 8900 共用）会让 resolveLibraryScope 在「未登录 + 有库 cookie」时
    // 直接 401，把 index.html 拦成一段 JSON——页面根本打不开。
    if (!pathOnly.startsWith('/api/')) return
    // 会话与管理接口不属于任何照片库：跳过作用域解析（理由见 isScopeExempt）。
    // 放在钩子最前面，避免这些路径被 cookie 里的库带着一起判。
    // 这里是**唯一**一道覆盖读写的豁免：下面的 checkWrite 对这批路径永远不会执行，
    // 所以别再往这里加「只是不想被写闸拦」的路径——那会连库都不判了。
    if (isScopeExempt(pathOnly)) {
      request.libraryScope = null
      return
    }
    const result = resolveLibraryScope(request)
    if (result === null) {
      request.libraryScope = null
      // 无库时读操作**不能一律放行**：handler 的 getDb() 会退回到挂载库，
      // 而挂载库可能是别人的（零库账号看到别人照片，见 checkReadWithoutScope）。
      const noScopeRead = checkReadWithoutScope(request)
      if (noScopeRead) {
        log.warn(
          `[scope] 拒绝读 ${request.method} ${request.url} → ${noScopeRead.status} ${noScopeRead.code}：${noScopeRead.message}`,
        )
        return reply.code(noScopeRead.status).send({ error: noScopeRead.message, code: noScopeRead.code })
      }
      // 写操作一律拒：没有库就没有「写到哪」的答案。例外见 exemptWriteAction（登录、建库）。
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

    /**
     * `managed`（超管看别人的库）：只登记关系，**不切上下文、不写 cookie**。
     *
     * 两条一起停掉的原因：
     *   ① 切上下文 = `getDb()` 指向别人的库 → 照片墙接口直接能读别人的照片，这是 S3 的死线
     *   ② 写 cookie = 之后每条不带 `?lib=` 的请求都落到别人的库上，超管自己的界面会莫名 403
     *
     * 注意这里**不能提前 return**：下面的读闸与写闸必须继续跑，否则 managed 的写请求
     * 会穿过钩子直接进 handler，而那时 `libraryPaths()` 指向的是**超管自己的挂载库**——
     * 「删别人库里的照片」会变成「删自己库里的同 id 照片」，比 403 糟糕得多。
     */
    if (result.role === 'owner') {
      // 进入该库的作用域：之后 handler 里所有 libraryPaths() / getDb() 都指向这个库，
      // 不依赖「模块当前库」这个全局状态（后台任务才用它）。
      enterLibraryScope(result.paths)
      /**
       * 只对「没有显式指定库」的请求顺手记住 cookie（多账号冷启动时落自己的默认库）。
       *
       * 显式带库 id 的请求（`?lib=` 的缩略图、`/api/libraries/:id/...` 管理接口）不能在这里写：
       *   ① 缩略图并发响应携带旧库 Set-Cookie，晚到的响应会把刚切完的库写回去；
       *   ② PATCH /api/libraries/:id/active 在钩子里写的是**目标库**，随后 handler 409 拒绝切库，
       *      浏览器却已收到目标库 cookie → /api/stats 读到另一个库，界面出现混合状态。
       * 成功切库由路由在 switchToLibrary 之后显式 setLibraryCookie；失败则纠正回激活库。
       */
      if (libraryIdFromParams(request) === null && libraryIdFromQuery(request) === null) {
        rememberLibrary(request, reply, result.library.id)
      }
    }

    // 读内容：managed 与无关系一律拒（见 READ_RULES）。放在写判定之前，
    // 因为读是更高频的越权面，且 `GET /api/assets?lib=N` 就是那条「读别人照片」的通道。
    const unreadable = checkRead(request, request.libraryScope)
    if (unreadable) {
      log.warn(
        `[scope] 拒绝读 ${request.method} ${request.url} → ${unreadable.status} ${unreadable.code}：${unreadable.message}`,
      )
      return reply.code(unreadable.status).send({ error: unreadable.message, code: unreadable.code })
    }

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
