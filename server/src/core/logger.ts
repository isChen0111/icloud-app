/**
 * 后端日志（阶段 2-4）
 *
 * 改造前全后端 100 处 `console.log('[db] 某某')`，问题不在「不好看」，在三点：
 *
 *  1. **没有级别**：调试用的逐条输出与「认证失败」混在一起，出问题时要在一屏里挑；
 *  2. **没有时间**：用户贴一段日志过来，看不出是启动时还是十分钟前；
 *  3. **没有作用域**：前缀 `[db]` 是人肉约定，同一模块换个人写就变成 `[DB]`、`[database]`。
 *
 * 这里给一个极小的实现（不引 pino 的原因：Fastify 自带的 pino 输出 JSON 行，
 * 而这个项目的日志是给「本机用户自己看」的，一行一条中文更好读；pino 仍留给
 * Fastify 自己的请求日志，两者不冲突）。
 *
 * 输出格式：
 *   `2026-12-13T11:20:00.123Z INFO  [db] assets.source 已回填：12198 行`
 *
 * 级别由 `LOG_LEVEL` 环境变量控制（debug | info | warn | error | silent），默认 info。
 * 迁移是**分批**的：本阶段先迁启动链路、数据库迁移、删库与迁移流程，
 * 其余模块仍是 console，两者可以共存（都写到 stdout/stderr，顺序不乱）。
 */
import util from 'node:util'

export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent'

const LEVEL_WEIGHT: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100,
}

/** 每条日志最终落到哪（测试里替换成数组收集器） */
export type LogSink = (line: string, level: LogLevel) => void

export interface Logger {
  debug: (message: string, ...args: unknown[]) => void
  info: (message: string, ...args: unknown[]) => void
  warn: (message: string, ...args: unknown[]) => void
  error: (message: string, ...args: unknown[]) => void
}

/** 输出到控制台：info 及以下走 stdout，warn/error 走 stderr（与 console 的原生行为一致） */
const consoleSink: LogSink = (line, level) => {
  if (level === 'warn' || level === 'error') process.stderr.write(`${line}\n`)
  else process.stdout.write(`${line}\n`)
}

/** 读 LOG_LEVEL；非法值一律退回 info（不因为环境变量写错就静音） */
export function resolveLevel(raw: string | undefined = process.env.LOG_LEVEL): LogLevel {
  const value = (raw ?? '').trim().toLowerCase()
  return value in LEVEL_WEIGHT ? (value as LogLevel) : 'info'
}

/**
 * 造一个带作用域的 logger。
 *
 * 参数用 `...args` 直接转 `util.format`，与 `console.log('a', b)` 的写法**完全一致**——
 * 这样从 console 迁过来是「换函数名」级别的改动，不会因为格式化差异改变日志内容。
 *
 * 迁移期约定：消息自带 `[tag] ` 前缀时，**用 tag 当作用域**、不再重复打 logger 作用域。
 * 老代码里 `[db]` / `[shutdown]` / `[libraries]` 这些前缀是人工维护的、已经写得到处都是，
 * 强行改掉既无收益又会让 100 处日志的文案一起变；等全部迁完再统一收掉前缀。
 */
export function createLogger(
  scope: string,
  sink: LogSink = consoleSink,
  level: LogLevel = resolveLevel(),
): Logger {
  const threshold = LEVEL_WEIGHT[level]
  const tagged = /^\[([^\]]+)\]\s*/

  const emit = (logLevel: Exclude<LogLevel, 'silent'>, message: string, args: unknown[]): void => {
    if (LEVEL_WEIGHT[logLevel] < threshold) return
    const text = args.length > 0 ? util.format(message, ...args) : message
    const matched = tagged.exec(text)
    const tag = matched ? matched[1] : scope
    const body = matched ? text.slice(matched[0].length) : text
    sink(`${new Date().toISOString()} ${logLevel.toUpperCase().padEnd(5)} [${tag}] ${body}`, logLevel)
  }

  return {
    debug: (message, ...args) => emit('debug', message, args),
    info: (message, ...args) => emit('info', message, args),
    warn: (message, ...args) => emit('warn', message, args),
    error: (message, ...args) => emit('error', message, args),
  }
}
