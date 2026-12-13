/**
 * 云端对齐检查：只读云端清单、只清理本地 icloud/ 下的副本，绝不写云端。
 */
import type {
  CloudDiffApplyResult,
  CloudDiffGroup,
  CloudDiffItemsResult,
  CloudDiffStatusResult,
} from '../types'
import { BASE, fetchWithTimeout, get, post } from './http.js'

/* ============ 云端对齐检查（只清理本地 icloud，绝不写云端） ============ */
/** 任务状态 + 最近报告摘要（运行中 1s 轮询） */
export function fetchCloudDiffState(): Promise<CloudDiffStatusResult> {
  return get('/clouddiff/state')
}

/** 启动对比（409 时抛出后端文案，如「同步任务执行中…」） */
export function startCloudDiff(): Promise<{ ok: boolean; runId?: string; state: unknown }> {
  return post('/clouddiff/scan', {})
}

export function cancelCloudDiff(): Promise<{ ok: boolean }> {
  return fetchWithTimeout(`${BASE}/clouddiff/scan`, { method: 'DELETE' }).then((r) => r.json())
}

/** 分组分页（一次 100 条，避免几千项塞进 DOM） */
export function fetchCloudDiffItems(
  runId: string,
  group: CloudDiffGroup,
  opts: { offset?: number; limit?: number } = {},
): Promise<CloudDiffItemsResult> {
  const offset = opts.offset ?? 0
  const limit = opts.limit ?? 100
  return get(
    `/clouddiff/items?runId=${encodeURIComponent(runId)}&group=${group}&offset=${offset}&limit=${limit}`,
  )
}

/** 某组全部 id（「全选本组」用；localOnly 才有意义） */
export function fetchCloudDiffIds(
  runId: string,
  group: CloudDiffGroup,
): Promise<{ runId: string; ids: number[]; bytes: number }> {
  return get(`/clouddiff/ids?runId=${encodeURIComponent(runId)}&group=${group}`)
}

/** 执行清理：直接删掉选中的本地副本（服务端会再次校验白名单 + size/mtime） */
export function applyCloudDiff(runId: string, ids: number[]): Promise<CloudDiffApplyResult> {
  return post('/clouddiff/apply', { runId, ids })
}
