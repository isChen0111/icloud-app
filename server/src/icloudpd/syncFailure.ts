/**
 * 同步中断分类与卡死进度判定（纯函数，便于单测）。
 *
 * 只分析「本次尝试」的日志尾部，不拿整段历史日志做匹配：上一次重试失败留下的
 * `Connection reset` 不能污染下一次已经变成会话失效的判定。
 */

export type SyncFailureKind = 'auth' | 'network' | 'unknown'

/** 会话/认证失效：不自动重试，必须让用户重新链接 iCloud */
const AUTH_PATTERNS: RegExp[] = [
  /authentication required/i,
  /session.*expired/i,
  /session.*invalid/i,
  /invalid session/i,
  /logged out/i,
  /重新登录/,
  /not authenticated/i,
  /login required/i,
  /authentication failed/i,
  /authentication error/i,
  /\bunauthorized\b/i,
  /\bHTTP(?:\s+Error)?\s*401\b/i,
  /\bstatus(?:\s+code)?\s*[:=]?\s*401\b/i,
  /\bHTTP(?:\s+Error)?\s*403\b/i,
  /\bstatus(?:\s+code)?\s*[:=]?\s*403\b/i,
]

/** 瞬时网络错误：有限自动重试 */
const NETWORK_PATTERNS: RegExp[] = [
  /connection\s*(?:reset|aborted|refused|closed|error|failed)/i,
  /connection(?:reset|aborted|refused)error/i,
  /remote\s*end\s*closed/i,
  /remotedisconnected/i,
  /incomplete\s*read/i,
  /chunkedencodingerror/i,
  /eof\s*occurred/i,
  /\bssl(?:error|:\s)/i,
  /\btimed?\s*out\b/i,
  /\btimeouterror\b/i,
  /socket\.timeout/i,
  /readtimeout|connecttimeout/i,
  /temporary failure in name resolution/i,
  /name or service not known/i,
  /nodename nor servname/i,
  /getaddrinfo/i,
  /\b(?:ENOTFOUND|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EPIPE|EHOSTUNREACH|ENETUNREACH)\b/i,
  /max retries exceeded/i,
  /too many retries/i,
  /broken pipe/i,
  /network is unreachable/i,
  /no route to host/i,
  /server closed/i,
  /proxyerror/i,
  /bad gateway/i,
  /service unavailable/i,
  /gateway time-?out/i,
  /too many requests/i,
  /\bHTTP(?:\s+Error)?\s*(?:429|500|502|503|504)\b/i,
  /\bstatus(?:\s+code)?\s*[:=]?\s*(?:429|500|502|503|504)\b/i,
]

export function isAuthFailureLine(line: string): boolean {
  return AUTH_PATTERNS.some((re) => re.test(line))
}

/**
 * 归类一次非零退出（或卡死）的失败原因。
 * 优先级：认证失效 > 瞬时网络 > 未知——同一段尾部日志里同时出现网络异常和会话过期时，
 * 会话过期需要用户介入，重试没有意义。
 */
export function classifySyncFailure(lines: readonly string[]): SyncFailureKind {
  const tail = lines.slice(-30).join('\n')
  if (!tail) return 'unknown'
  if (AUTH_PATTERNS.some((re) => re.test(tail))) return 'auth'
  if (NETWORK_PATTERNS.some((re) => re.test(tail))) return 'network'
  return 'unknown'
}

export interface StallProgressInput {
  now: number
  /** 最近一次日志输出或下载文件写入的本地时间戳 */
  lastActivityAt: number
  timeoutMs: number
  /** 下载目录里 .part 临时文件最近一次写入时间；没有临时文件/读不到时为 null */
  downloadActivityAt?: number | null
}

export interface StallProgressResult {
  stalled: boolean
  activityAt: number
}

/**
 * 同步无进展看门狗的状态推进。
 *
 * 看门狗只认两类真实进展：icloudpd 有新日志输出，或下载目录里的 `.part` 临时文件最近有写入
 * （由调用方扫描文件 mtime 得到）。两者都没有达到阈值才判定僵死。
 * 文件时间戳晚于 `now`（时钟偏差或异常 mtime）时忽略，避免每次都刷新到当前时刻导致看门狗永不触发。
 */
export function evaluateStallProgress(input: StallProgressInput): StallProgressResult {
  let activityAt = input.lastActivityAt
  const fileActivityAt = input.downloadActivityAt
  if (
    typeof fileActivityAt === 'number' &&
    Number.isFinite(fileActivityAt) &&
    fileActivityAt <= input.now &&
    fileActivityAt > activityAt
  ) {
    activityAt = fileActivityAt
  }

  return {
    stalled: input.timeoutMs > 0 && input.now - activityAt >= input.timeoutMs,
    activityAt,
  }
}
