/**
 * 统一错误契约（阶段 2-2）
 *
 * 改造前：14 个路由文件里 110 处 `reply.code(4xx).send({ error: '人话' })`，
 * 只有一句中文、没有机器可读的标识。后果有三个：
 *
 *  1. 前端只能把 message 原样弹出来，想「按原因走不同分支」（比如 409 是库忙还是账号被占）
 *     只能靠字符串匹配中文，改一个字就悄悄失效；
 *  2. 抛出的异常走 Fastify 默认处理器，形状是 `{statusCode, error: 'Bad Request', message}`，
 *     与手写响应的 `{error}` **不是同一个形状**，前端要写两套解析；
 *  3. 500 会把内部异常消息直接吐给浏览器（栈里的绝对路径、SQL 片段都可能带出去）。
 *
 * 现在的契约：**失败响应永远是 `{ error: 人话, code: 机器码 }`**，`error` 保持原样
 * （前端 `client.ts` 读的就是它，不能改），`code` 是新增的第二字段。
 *
 * 为什么用 onSend 兜底而不是去改 110 处调用点：
 *  - 这一阶段的目标是「先只加 code」（决策 A-2' 的落地口径），不该顺手改文案、改状态码，
 *    那会把一个纯增量改动变成 110 处需要逐条复审的改动；
 *  - 兜底钩子只补一个字段，不覆盖已显式给出的 code——将来哪个路由想给精确码
 *    （如 `LIB_BUSY`），自己 `send({ error, code })` 就生效，不必等基建再改一轮。
 *
 * 精确码目前只按状态码给（BAD_REQUEST / NOT_FOUND / CONFLICT …）。这是有意的：
 * 「库忙」「账号被占」这类业务码等到对应路由迁到 zod/AppError（2-3）时逐个加，
 * 一次加一个、加一个测一个，而不是现在先编一百个码出来。
 */
import type { FastifyError, FastifyInstance, FastifyReply } from 'fastify'

/** 机器码表。值即字面量，前端/日志里出现的就是这些字符串 */
export const ErrorCodes = {
  /** 参数不合法（含 zod 校验失败） */
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  BAD_REQUEST: 'BAD_REQUEST',
  UNAUTHORIZED: 'UNAUTHORIZED',
  FORBIDDEN: 'FORBIDDEN',
  NOT_FOUND: 'NOT_FOUND',
  METHOD_NOT_ALLOWED: 'METHOD_NOT_ALLOWED',
  CONFLICT: 'CONFLICT',
  PAYLOAD_TOO_LARGE: 'PAYLOAD_TOO_LARGE',
  UNSUPPORTED_MEDIA_TYPE: 'UNSUPPORTED_MEDIA_TYPE',
  UNPROCESSABLE_ENTITY: 'UNPROCESSABLE_ENTITY',
  TOO_MANY_REQUESTS: 'TOO_MANY_REQUESTS',
  /** 未预期的服务端错误（对外只给这句话，细节进日志） */
  INTERNAL: 'INTERNAL',
  NOT_IMPLEMENTED: 'NOT_IMPLEMENTED',
  SERVICE_UNAVAILABLE: 'SERVICE_UNAVAILABLE',
} as const

export type ErrorCode = (typeof ErrorCodes)[keyof typeof ErrorCodes]

/**
 * 业务错误：想给精确码时抛它（或 `badRequest()` 等工厂），由统一处理器落成响应。
 *
 * 不用 `reply.send` 是因为「校验 → 抛错 → 中间层不用逐层判断返回值」比
 * 「每层都 if (!ok) return reply...」更好读，也更难漏。
 */
export class AppError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message)
    this.name = 'AppError'
  }
}

export const badRequest = (message: string, code: string = ErrorCodes.INVALID_ARGUMENT, details?: unknown) =>
  new AppError(400, code, message, details)
export const notFound = (message: string, code: string = ErrorCodes.NOT_FOUND) =>
  new AppError(404, code, message)
export const conflict = (message: string, code: string = ErrorCodes.CONFLICT) =>
  new AppError(409, code, message)
export const forbidden = (message: string, code: string = ErrorCodes.FORBIDDEN) =>
  new AppError(403, code, message)

/** 状态码 → 兜底机器码。没列出来的走 `HTTP_<status>`，保证任何情况都有 code */
export function codeForStatus(status: number): string {
  const table: Record<number, string> = {
    400: ErrorCodes.BAD_REQUEST,
    401: ErrorCodes.UNAUTHORIZED,
    403: ErrorCodes.FORBIDDEN,
    404: ErrorCodes.NOT_FOUND,
    405: ErrorCodes.METHOD_NOT_ALLOWED,
    409: ErrorCodes.CONFLICT,
    413: ErrorCodes.PAYLOAD_TOO_LARGE,
    415: ErrorCodes.UNSUPPORTED_MEDIA_TYPE,
    422: ErrorCodes.UNPROCESSABLE_ENTITY,
    429: ErrorCodes.TOO_MANY_REQUESTS,
    500: ErrorCodes.INTERNAL,
    501: ErrorCodes.NOT_IMPLEMENTED,
    503: ErrorCodes.SERVICE_UNAVAILABLE,
  }
  return table[status] ?? `HTTP_${status}`
}

/** 错误响应体形状（前端只需认这两个字段） */
export interface ErrorBody {
  error: string
  code: string
  details?: unknown
}

/**
 * 把 schema 校验失败拼成一句人话：`body.name：库名不能为空`。
 *
 * 只取第一条：用户一次改一个字段，列五条错误反而看不清该先改哪个
 * （完整 issues 仍在日志里，排查时能拿到）。
 */
function describeValidation(validation: { instancePath?: string; message?: string }[]): string {
  const first = validation[0]
  const where = (first?.instancePath ?? '').replace(/^\//, '').replace(/\//g, '.')
  const message = first?.message ?? '参数不合法'
  return where ? `${where}：${message}` : message
}

/** 是否已是「带 code 的错误响应」——用于避免重复加工 */ function isErrorBody(
  value: unknown,
): value is ErrorBody {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const body = value as Record<string, unknown>
  return typeof body.error === 'string' && typeof body.code === 'string'
}

/**
 * 挂上统一错误契约。必须在所有路由注册**之前**调用（Fastify 的 handler/hook 作用范围
 * 是「注册之后」的上下文）。
 */
export function registerErrorHandler(app: FastifyInstance): void {
  /**
   * 1) 抛出来的异常：统一成 `{error, code}`。
   *
   * 500 一律对外说「服务器内部错误」，原始信息进日志——错误响应里带栈或 SQL 是
   * 把内网细节送给浏览器，而这些细节对用户没有任何用处。
   */
  app.setErrorHandler((err: FastifyError | AppError, request, reply) => {
    if (err instanceof AppError) {
      const body: ErrorBody = { error: err.message, code: err.code }
      if (err.details !== undefined) body.details = err.details
      return reply.code(err.status).send(body)
    }
    // Fastify schema 校验失败（2-3 起由 zod 校验器产出）：把「哪个字段、错在哪」拼成人话
    if (err.validation) {
      return reply
        .code(400)
        .send({ error: describeValidation(err.validation), code: ErrorCodes.INVALID_ARGUMENT })
    }
    const status = typeof err.statusCode === 'number' && err.statusCode >= 400 ? err.statusCode : 500
    if (status >= 500) {
      request.log.error({ err }, '未预期的服务端错误')
      return reply.code(status).send({ error: '服务器内部错误', code: ErrorCodes.INTERNAL })
    }
    // 4xx 来自框架/插件（413 超限、415 类型不对、429 限流…）：文案照旧，补上 code
    return reply.code(status).send({ error: err.message, code: codeForStatus(status) })
  })

  /**
   * 2) 手写的错误响应：只补 `code`，不改 `error`、不改状态码。
   *
   * 为什么挂在 onSend：Fastify 在 onSend 时 payload 已序列化成字符串，
   * 补字段要「解析 → 合并 → 再序列化」。错误体都很小（这里再加 8 KB 上限兜底），
   * 而这一点开销换来的是 110 处调用点零改动。
   */
  app.addHook('onSend', async (request, reply, payload) => {
    if (reply.statusCode < 400) return payload
    if (typeof payload !== 'string' || payload.length === 0) return payload
    // 错误体不该有这么长；超长说明不是错误体（或已另有内容），不动它
    if (payload.length > 8 * 1024) return payload
    const contentType = reply.getHeader('content-type')
    if (typeof contentType !== 'string' || !contentType.includes('json')) return payload
    try {
      const body: unknown = JSON.parse(payload)
      if (isErrorBody(body)) return payload
      if (!body || typeof body !== 'object' || Array.isArray(body)) return payload
      const shaped = body as Record<string, unknown>
      if (typeof shaped.error !== 'string') return payload
      return JSON.stringify({ ...shaped, code: codeForStatus(reply.statusCode) })
    } catch {
      // 不是 JSON（理论上不会到这里）：原样返回，别把正常响应改坏
      return payload
    }
  })
}

/**
 * 便捷：在路由里显式给出精确码（不想抛异常时用）。
 * `onSend` 发现已有 code 就不会覆盖。
 */
export function sendError(
  reply: FastifyReply,
  status: number,
  message: string,
  code: string = codeForStatus(status),
): FastifyReply {
  return reply.code(status).send({ error: message, code })
}
