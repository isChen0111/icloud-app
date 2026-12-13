/**
 * 视频迁移域：候选、预检、执行、停、补搬、状态。
 */
import type {
  MigrateCandidatesResult,
  MigratePrecheckReport,
  MigrateStatusResult,
  MigrateVerdict,
} from '../types'
import { del, get, post, postWithTimeout } from './http.js'

/* ============ 视频迁移（iCloud 瘦身） ============ */

/** 候选（按容量降序；minSize 单位 MB，只接受后端白名单里的档位） */
export function fetchMigrateCandidates(minSize = 0, limit = 100): Promise<MigrateCandidatesResult> {
  return get(`/migrate/candidates?minSize=${minSize}&limit=${limit}`)
}

/** 预检：云端 dry-run，只读。可能要跑一两分钟，调用方要给「正在核对云端」的等待态 */
export function precheckMigrate(ids: number[]): Promise<{ ok: boolean; report: MigratePrecheckReport }> {
  // 预检要跑一次 icloudpd，20s 的全局超时不够，单独放宽到 5 分钟
  return postWithTimeout('/migrate/precheck', { ids }, 5 * 60_000)
}

/**
 * 执行（删云端 + 搬本地）：立即返回 batchId，进度靠轮询。
 *
 * 不再传 runId：准入条件改成后端「每个 id 都有新鲜预检结论」，
 * 这样用户可以分几次预检、最后一起执行。
 */
export function applyMigrate(ids: number[]): Promise<{ ok: boolean; batchId: string }> {
  return post('/migrate/apply', { ids })
}

/** 逐条预检结论（重开窗口恢复徽标，避免整批重跑） */
export function fetchMigrateVerdicts(): Promise<{
  libraryId: number
  updatedAt: number | null
  items: { id: number; kind: MigrateVerdict; detail?: string; at: number }[]
}> {
  return get('/migrate/verdicts')
}

/** 停止（云端已删的条目仍会搬完） */
export function cancelMigrateApply(): Promise<{ ok: boolean }> {
  return del('/migrate/apply', {})
}

/**
 * 补搬：把「云端已删、本地没搬成」的条目搬进导入目录，完全不碰云端。
 * 不需要参数——条目由服务端从台账算出来（前端不该有机会指定任意 assetId）。
 */
export function moveMigrateFixups(): Promise<{ ok: boolean; batchId: string; skipped: number }> {
  return post('/migrate/fixups/move', {})
}

export function fetchMigrateState(): Promise<MigrateStatusResult> {
  return get('/migrate/state')
}
