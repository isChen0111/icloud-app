/**
 * 审计日志（阶段 3.5-B 第 5 项）
 *
 * 记什么：每一次**写操作**——谁（用户）、在哪个库、做了什么、结果如何（状态码）。
 * 不记读操作：浏览一天几万次，写进去只会把有用的那几十行淹掉。
 *
 * 为什么现在就要有：多用户之后，「这张照片怎么没了」不再只能是主人自己干的。
 * 没有审计时，唯一的答案是「有人点了删除」，而且连「有人」是谁都指不出来。
 *
 * 三条刻意：
 *   - **用户名与库名存快照**，不只存 id：用户改名、库被删除之后，光有 id 还原不出当时的现场，
 *     而「谁删的」恰恰是这些对象消失之后才最需要回答的问题。
 *   - **不建外键**（见 metaMigrations v3）：审计要记录的就是已经不存在的东西，
 *     CASCADE 会把最该留下的那几行一起带走。
 *   - **失败不影响响应**：写审计失败只记一行 warn。反过来（审计写不进去就 500）
 *     等于用一个附属功能把主流程卡死，用户会看到「删照片失败」但其实已经删了。
 */
import { getMetaDb } from '../db/libraries.js'
import { createLogger } from './logger.js'

const log = createLogger('audit')

/** 保留期：一年。家用场景一年几十万行顶天，不必更激进 */
export const AUDIT_RETENTION_DAYS = 365

export interface AuditInput {
  userId: number | null
  username: string | null
  libraryId: number | null
  libraryName: string | null
  action: string
  method: string
  path: string
  status: number
  ip: string | null
}

export interface AuditRow {
  id: number
  at: string
  user_id: number | null
  username: string | null
  library_id: number | null
  library_name: string | null
  action: string
  method: string
  path: string
  status: number
  ip: string | null
}

export function recordAudit(entry: AuditInput): void {
  try {
    getMetaDb()
      .prepare(
        `INSERT INTO audit_log (at, user_id, username, library_id, library_name, action, method, path, status, ip)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        new Date().toISOString(),
        entry.userId,
        entry.username,
        entry.libraryId,
        entry.libraryName,
        entry.action,
        entry.method,
        entry.path,
        entry.status,
        entry.ip,
      )
  } catch (err) {
    log.warn(`[audit] 写入失败（不影响主流程）：${(err as Error).message}`)
  }
}

/** 最近的审计记录（按时间倒序） */
export function listAudit(opts: { limit?: number; libraryId?: number } = {}): AuditRow[] {
  const limit = Math.max(1, Math.min(opts.limit ?? 100, 1000))
  if (opts.libraryId !== undefined) {
    return getMetaDb()
      .prepare(`SELECT * FROM audit_log WHERE library_id = ? ORDER BY id DESC LIMIT ?`)
      .all(opts.libraryId, limit) as AuditRow[]
  }
  return getMetaDb().prepare(`SELECT * FROM audit_log ORDER BY id DESC LIMIT ?`).all(limit) as AuditRow[]
}

/**
 * 清理过期记录（启动时跑一次）。
 *
 * 用「时间字符串比较」而不是日期函数：`at` 一律是 `Date.toISOString()` 的定长 UTC 串，
 * 字典序就是时间序，能直接用上 idx_audit_at。
 */
export function purgeOldAudit(days = AUDIT_RETENTION_DAYS): number {
  try {
    const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString()
    const info = getMetaDb().prepare(`DELETE FROM audit_log WHERE at < ?`).run(cutoff)
    if (info.changes > 0) log.info(`[audit] 清理 ${info.changes} 条超过 ${days} 天的记录`)
    return info.changes
  } catch (err) {
    log.warn(`[audit] 清理失败：${(err as Error).message}`)
    return 0
  }
}
