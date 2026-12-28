/**
 * HTTP 底座：超时、错误文案、DELETE/自定义超时。
 *
 * 从 client.ts 拆出来，是因为 6 个业务域文件都要用它。它自己不含任何接口定义，
 * 也不认识任何一个域的返回类型——一条「往哪发、怎么发、失败怎么说」的通道。
 */

/** URL 前缀。所有路径都写相对路径，跨域由 vite 代理处理（见 vite.config.ts） */
export const BASE = '/api'

/**
 * 带机器码的接口错误。
 *
 * 为什么需要它：错误契约早就统一成 `{error, code, details}`（见后端 core/errors.ts），
 * 但前端一直把它压成一句话，于是「按原因走分支」只能靠中文匹配——典型例子是
 * 接管确认（409 `SESSION_ACTIVE` 要弹「继续登录会让那台退出」而不是一个红条），
 * 以及改密码时旧密码错（400 `BAD_PASSWORD` 要指到「当前密码」那一栏）。
 *
 * 仍然 `extends Error`：所有现存 `catch (e) { e.message }` 的代码不用改一行。
 */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null,
    message: string,
    readonly details?: unknown,
  ) {
    super(message)
    this.name = 'ApiError'
  }
}

/**
 * 请求超过本次等待上限。
 *
 * 单独成类而不是只靠中文文案判断：云端删除这类长接口超时后服务端可能仍在跑，
 * 页面要据此提示「稍后刷新确认、不要立即重复删除」，不能当成普通业务失败回滚。
 */
export class RequestTimeoutError extends Error {
  constructor() {
    super('请求超时，请稍后重试')
    this.name = 'RequestTimeoutError'
  }
}

/** 把一次失败响应折成 ApiError（body 不是 JSON 时用状态码兜底） */
async function toApiError(path: string, res: Response): Promise<ApiError> {
  const fallback = `API ${path} → ${res.status}`
  try {
    const body = (await res.json()) as { error?: unknown; code?: unknown; details?: unknown }
    return new ApiError(
      res.status,
      typeof body.code === 'string' ? body.code : null,
      typeof body.error === 'string' ? body.error : fallback,
      body.details,
    )
  } catch {
    return new ApiError(res.status, null, fallback)
  }
}

/**
 * 请求超时（毫秒）。审查 C-18：fetch 默认没有超时，后端假死 / icloudpd spawn 挂住时
 * 请求会一直 pending，前端把「关闭弹窗」等动作 await 在它上面 → 只能刷新页面。
 * 这里给所有走 get/post 的请求加一个 AbortController 兜底超时。
 */
const REQUEST_TIMEOUT_MS = 20000

/** 带超时的 fetch：到点 abort，调用方 catch 到 AbortError（文案统一成「请求超时」） */
export async function fetchWithTimeout(
  input: RequestInfo,
  init: RequestInit = {},
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<Response> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    return await fetch(input, { ...init, signal: init.signal ?? ctrl.signal })
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw new RequestTimeoutError()
    }
    throw err
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 唯一出站口：带超时的 fetch + 401 兜底。
 *
 * 所有请求都必须从这里出去。手写 `fetch()` 的调用点会同时丢掉两件事：
 *   - 20s 超时（后端假死时前端会一直 pending，把「关弹窗」等动作卡住）
 *   - 401 兜底（被踢下线后不跳登录页，用户只看到一堆失败提示）
 * 这不是「风格问题」，是漏一处就少一层保护，所以 `scripts/check.sh` 里有 grep 守卫。
 */
export async function request(
  path: string,
  init: RequestInit = {},
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<Response> {
  const res = await fetchWithTimeout(`${BASE}${path}`, init, timeoutMs)
  noteUnauthorized(path, res)
  return res
}

export async function get<T>(path: string): Promise<T> {
  const res = await request(path)
  if (!res.ok) throw await toApiError(path, res)
  return res.json() as Promise<T>
}

/**
 * 401 兜底：会话失效（被踢 / 过期 / 换了账号）时通知根组件切回登录页。
 *
 * 为什么放在这一层而不是每个调用点 catch：调用点有几十处，每处都写「如果 401 就
 * 跳登录」等于赌「以后新增的记得写」，漏一处就是一片空白页 + 一堆红色报错。
 *
 * 排除 `/session/login`：那里的 401 是「账号或密码不对」，不是会话失效——
 * 不发这个事件，用户还能继续在登录页改密码重试。
 */
function noteUnauthorized(path: string, res: Response): void {
  if (res.status !== 401) return
  if (path.startsWith('/session/login')) return
  window.dispatchEvent(new CustomEvent('plib:unauthorized'))
}

export async function post<T>(path: string, body: unknown): Promise<T> {
  const res = await request(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!res.ok) throw await toApiError(path, res)
  return res.json() as Promise<T>
}

/**
 * PATCH + JSON。
 *
 * 与 post 同构，只多一个方法。抽出来是因为「手写 fetch 再拼错误文案」已经在
 * 切库、改库配置、管理台三处出现，第四处开始就该收进底座了。
 */
export async function patch<T>(path: string, body: unknown): Promise<T> {
  const res = await request(path, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!res.ok) throw await toApiError(path, res)
  return res.json() as Promise<T>
}

/**
 * 带自定义超时的 POST。
 *
 * 为什么需要：全局 20s 超时是给普通接口的兜底，而「视频迁移预检」要跑一次 icloudpd
 * 云端核对（百级条目实测分钟级）。沿用 20s 会让前端在云端正常工作时误报「请求超时」。
 */
export async function postWithTimeout<T>(path: string, body: unknown, timeoutMs: number): Promise<T> {
  // 这里原来漏了 noteUnauthorized：预检跑几分钟，中途被踢下线的话
  // 用户会看到「迁移预检失败」而不是回登录页
  const res = await request(
    path,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
    timeoutMs,
  )
  if (!res.ok) throw await toApiError(path, res)
  return res.json() as Promise<T>
}

/** DELETE + JSON body：Fastify 支持 DELETE 带 body，这里统一处理错误文案；长接口可传 timeoutMs */
export async function del<T>(path: string, body: unknown, timeoutMs?: number): Promise<T> {
  const res = await request(
    path,
    {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body ?? {}),
    },
    timeoutMs,
  )
  if (!res.ok) throw await toApiError(path, res)
  return res.json() as Promise<T>
}
