/**
 * iCloud 同步域：启动、查状态、取消。
 */
import type { SyncStateLite } from '../types'
import { BASE, get, post } from './http.js'

/** 启动同步任务（kind: full 全量拉取 / inc 增量同步） */
export function startSync(
  libraryId: number,
  kind: 'full' | 'inc',
): Promise<{ ok: boolean; sync: SyncStateLite }> {
  return post(`/library/${libraryId}/sync`, { kind })
}

/** 同步任务状态（轮询；不含日志，日志只在 /api/stats 里带回） */
export function fetchSync(libraryId: number): Promise<{ sync: SyncStateLite }> {
  return get(`/library/${libraryId}/sync`)
}

/** 取消同步任务 */
export function cancelSync(libraryId: number): Promise<{ ok: boolean; sync: SyncStateLite }> {
  return fetch(`${BASE}/library/${libraryId}/sync`, { method: 'DELETE' }).then((r) => r.json())
}
