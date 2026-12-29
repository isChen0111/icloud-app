/**
 * sync_runtime：同步下载子进程的运行登记（meta.db v13 引入，当前 v14 基线已包含）。
 *
 * 一行对应一个库「当前/上次」的同步任务：
 *   - running：spawn 成功后写入 pid；正常退出、取消、重试替换、删库时清除；
 *   - interrupted：下次进程启动时发现上一条 running 记录仍在，清理遗留进程后改写，
 *     供该库首次激活时恢复「上次同步被异常中断，可继续拉取」的界面状态。
 *
 * 这里只做 SQL 读写，不涉及进程校验；进程探测与恢复见 icloudpd/syncProcessGuard.ts。
 */
import { getMetaDb } from './libraries.js'

export type SyncRuntimeStatus = 'running' | 'interrupted'
export type SyncRuntimeKind = 'full' | 'inc'

export interface SyncRuntimeRow {
  libraryId: number
  status: SyncRuntimeStatus
  pid: number | null
  kind: SyncRuntimeKind
  startedAt: string | null
  updatedAt: string
}

interface RawRow {
  library_id: number
  status: string
  pid: number | null
  kind: string
  started_at: string | null
  updated_at: string
}

function toRow(raw: RawRow): SyncRuntimeRow {
  return {
    libraryId: raw.library_id,
    status: raw.status as SyncRuntimeStatus,
    pid: raw.pid,
    kind: raw.kind === 'inc' ? 'inc' : 'full',
    startedAt: raw.started_at,
    updatedAt: raw.updated_at,
  }
}

/** 写入/覆盖一条 running 登记（失败由调用方记录日志，不影响下载） */
export function upsertRunningSyncRuntime(input: {
  libraryId: number
  pid: number
  kind: SyncRuntimeKind
  startedAt?: string | null
}): void {
  const now = new Date().toISOString()
  getMetaDb()
    .prepare(
      `INSERT INTO sync_runtime (library_id, status, pid, kind, started_at, updated_at)
       VALUES (?, 'running', ?, ?, ?, ?)
       ON CONFLICT(library_id) DO UPDATE SET
         status = 'running',
         pid = excluded.pid,
         kind = excluded.kind,
         started_at = excluded.started_at,
         updated_at = excluded.updated_at`,
    )
    .run(input.libraryId, input.pid, input.kind, input.startedAt ?? now, now)
}

export function getSyncRuntime(libraryId: number): SyncRuntimeRow | null {
  const raw = getMetaDb()
    .prepare(
      `SELECT library_id, status, pid, kind, started_at, updated_at
         FROM sync_runtime WHERE library_id = ?`,
    )
    .get(libraryId) as RawRow | undefined
  return raw ? toRow(raw) : null
}

export function listRunningSyncRuntimes(): SyncRuntimeRow[] {
  const raw = getMetaDb()
    .prepare(
      `SELECT library_id, status, pid, kind, started_at, updated_at
         FROM sync_runtime WHERE status = 'running' ORDER BY library_id`,
    )
    .all() as RawRow[]
  return raw.map(toRow)
}

/**
 * 写入一条 interrupted 登记（启动时清理掉「没有登记记录」的同步孤儿后补记，
 * 让界面仍能给出「继续拉取」提示）。
 */
export function upsertInterruptedSyncRuntime(input: {
  libraryId: number
  kind: SyncRuntimeKind
  startedAt?: string | null
}): void {
  const now = new Date().toISOString()
  getMetaDb()
    .prepare(
      `INSERT INTO sync_runtime (library_id, status, pid, kind, started_at, updated_at)
       VALUES (?, 'interrupted', NULL, ?, ?, ?)
       ON CONFLICT(library_id) DO UPDATE SET
         status = 'interrupted',
         pid = NULL,
         kind = excluded.kind,
         started_at = COALESCE(sync_runtime.started_at, excluded.started_at),
         updated_at = excluded.updated_at`,
    )
    .run(input.libraryId, input.kind, input.startedAt ?? null, now)
}

/** 把 running 记录标为 interrupted（启动恢复用） */
export function markSyncRuntimeInterrupted(libraryId: number): void {
  getMetaDb()
    .prepare(
      `UPDATE sync_runtime
          SET status = 'interrupted', pid = NULL, updated_at = ?
        WHERE library_id = ? AND status = 'running'`,
    )
    .run(new Date().toISOString(), libraryId)
}

/** 只清除「仍是这次 PID」的 running 记录，避免旧进程迟到的 exit 误清掉新任务 */
export function clearSyncRuntimeIfPidMatches(libraryId: number, pid: number): void {
  getMetaDb()
    .prepare(
      `DELETE FROM sync_runtime
        WHERE library_id = ? AND status = 'running' AND pid = ?`,
    )
    .run(libraryId, pid)
}

/** 强制清除某库的登记（新任务开始、删库清理时使用） */
export function deleteSyncRuntime(libraryId: number): void {
  getMetaDb().prepare(`DELETE FROM sync_runtime WHERE library_id = ?`).run(libraryId)
}
