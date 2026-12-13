/**
 * 会话表读写（阶段 3.5-A）
 *
 * 核心取舍：**库里只存 token 的 sha256，明文只活在前端 cookie 里**。
 * meta.db 是本机磁盘上的明文文件，一旦被拷走，存明文 token 等于把所有人当前的
 * 登录状态一起送出去；存哈希则拿到库也只能看到一串摘要。
 *
 * 过期策略：签发时写死 `expires_at`（默认 30 天），读的时候判一次、顺手删掉过期的。
 * 不做滑动续期——「多久没来就失效」对家用相册没有意义，反而让「设备列表 / 踢下线」
 * （阶段 3.5 第 14 项）变得说不清。last_seen_at 仍然记，用于展示。
 */
import crypto from 'node:crypto'
import { getMetaDb } from '../../db/libraries.js'
import { getUserById, type UserRow } from './users.js'

/** 会话有效期（天）。30 天：一个月没打开过的设备重新登录一次不算打扰 */
export const SESSION_TTL_DAYS = 30

/** cookie 名。`plib_sid` = photo library session id */
export const SESSION_COOKIE = 'plib_sid'

export interface SessionRow {
  token_hash: string
  user_id: number
  created_at: string
  last_seen_at: string
  expires_at: string
  user_agent: string | null
}

export interface IssuedSession {
  /** 明文 token，只在这次响应里出现一次 */
  token: string
  expiresAt: Date
}

/** sha256(token) → hex。查表与写入都用它，明文永不落库 */
export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex')
}

function nowIso(): string {
  return new Date().toISOString()
}

/** 签发会话。同一用户可以有多个（多设备），互不影响 */
export function issueSession(userId: number, userAgent?: string | null): IssuedSession {
  const token = crypto.randomBytes(32).toString('base64url')
  const now = new Date()
  const expires = new Date(now.getTime() + SESSION_TTL_DAYS * 24 * 60 * 60 * 1000)
  getMetaDb()
    .prepare(
      `INSERT INTO sessions (token_hash, user_id, created_at, last_seen_at, expires_at, user_agent)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(
      hashToken(token),
      userId,
      now.toISOString(),
      now.toISOString(),
      expires.toISOString(),
      userAgent ?? null,
    )
  pruneUserSessions(userId)
  return { token, expiresAt: expires }
}

/**
 * 每个账号最多保留最近的 N 条会话（默认 10）。
 *
 * 为什么需要：本机回环在**没有 cookie 时**每次请求都会自动签发一条（浏览器有 cookie，
 * 所以平时只占一条；但 curl / 脚本 / 反复清 cookie 会持续堆积）。实测一台机器的
 * meta.db 里同一个账号积了 26 条，设备列表里排满 `curl/8.19.0`——那不是用户能理解的
 * 「设备」，也让他找不到真正想踢的那台手机。
 *
 * 为什么是「删最旧的」而不是「不显示最旧的」：会话是真的凭据，藏起来但仍有効，
 * 「设备列表里看不到却还能用」比直接作废更糟。10 条对家用（手机 + 平板 + 两三台电脑 +
 * 几个浏览器的多份）够宽，超出的是自动化留下的。
 *
 * 30 天 TTL 仍然独立生效：这里管条数上限，`purgeExpiredSessions` 管时间上限。
 */
export function pruneUserSessions(userId: number, keep = 10): number {
  const info = getMetaDb()
    .prepare(
      `DELETE FROM sessions
        WHERE user_id = ?
          AND token_hash NOT IN (
            SELECT token_hash FROM sessions WHERE user_id = ? ORDER BY last_seen_at DESC, rowid DESC LIMIT ?
          )`,
    )
    .run(userId, userId, keep)
  return info.changes
}

export interface ResolvedSession {
  session: SessionRow
  user: UserRow
}

/**
 * 用明文 token 解析会话。过期 / 用户已被删 → 返回 null（并顺手清掉过期行）。
 *
 * 用户被删的情况必须显式处理：`sessions` 有 ON DELETE CASCADE，理论上不会残留，
 * 但外键只在 PRAGMA foreign_keys=ON 的连接上生效，别把正确性押在这上面。
 */
export function resolveSession(token: string | undefined | null): ResolvedSession | null {
  if (!token) return null
  const tokenHash = hashToken(token)
  const row = getMetaDb().prepare(`SELECT * FROM sessions WHERE token_hash = ?`).get(tokenHash) as
    SessionRow | undefined
  if (!row) return null
  if (Date.parse(row.expires_at) <= Date.now()) {
    revokeSessionByHash(tokenHash)
    return null
  }
  const user = getUserById(row.user_id)
  if (!user) {
    revokeSessionByHash(tokenHash)
    return null
  }
  return { session: row, user }
}

/** 更新 last_seen_at。节流：5 分钟内重复请求不写盘（照片墙滚起来是几十个请求/分） */
const TOUCH_INTERVAL_MS = 5 * 60 * 1000

export function touchSession(tokenHash: string, lastSeenAt: string): void {
  if (Date.now() - Date.parse(lastSeenAt) < TOUCH_INTERVAL_MS) return
  getMetaDb().prepare(`UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?`).run(nowIso(), tokenHash)
}

export function revokeSession(token: string): void {
  revokeSessionByHash(hashToken(token))
}

export function revokeSessionByHash(tokenHash: string): void {
  getMetaDb().prepare(`DELETE FROM sessions WHERE token_hash = ?`).run(tokenHash)
}

/**
 * 踢掉某个用户的全部会话（改口令后必须调；也可以用来「退出所有设备」）。
 * @param exceptTokenHash 保留当前这一条（自己改口令时不该把自己踢下线）
 */
export function revokeUserSessions(userId: number, exceptTokenHash?: string): number {
  const info = exceptTokenHash
    ? getMetaDb()
        .prepare(`DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?`)
        .run(userId, exceptTokenHash)
    : getMetaDb().prepare(`DELETE FROM sessions WHERE user_id = ?`).run(userId)
  return info.changes
}

/** 某用户的会话列表（「设备列表」用，按最近活跃倒序） */
export function listUserSessions(userId: number): SessionRow[] {
  return getMetaDb()
    .prepare(`SELECT * FROM sessions WHERE user_id = ? ORDER BY last_seen_at DESC`)
    .all(userId) as SessionRow[]
}

/** 清掉所有过期会话（启动时跑一次即可，量小） */
export function purgeExpiredSessions(): number {
  const info = getMetaDb().prepare(`DELETE FROM sessions WHERE expires_at <= ?`).run(nowIso())
  return info.changes
}
