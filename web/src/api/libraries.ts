/**
 * 照片库域：列表、建库、切库、改配置、删库。
 */
import type { LibrariesResult, LibraryInfo } from '../types'
import { BASE, get, post } from './http.js'

/* ============ P0 照片库（icloudpd 同步） ============ */

/** 库列表（account 脱敏） */
export function fetchLibraries(): Promise<LibrariesResult> {
  return get<LibrariesResult>('/libraries')
}

/** 新建照片库并激活（首次引导「设置库名」步骤） */
export function createLibrary(name: string): Promise<{ ok: boolean; library: LibraryInfo; note?: string }> {
  return post('/libraries', { name })
}

/** 切换激活库（热切换：停旧库资源 → 重扫新库） */
export function switchLibrary(id: number): Promise<{ ok: boolean; activeId: number; unchanged?: boolean }> {
  return fetch(`${BASE}/libraries/${id}/active`, { method: 'PATCH' }).then(async (r) => {
    if (!r.ok) {
      const error = (await r.json()) as { error?: unknown }
      throw new Error(typeof error.error === 'string' ? error.error : `API /libraries/${id}/active → ${r.status}`)
    }
    return r.json() as Promise<{ ok: boolean; activeId: number; unchanged?: boolean }>
  })
}

/** 更新单库参数：untilFound（增量连续 N 个已存在则停）/ recentLimit（0=全量不限）/ detailCacheDays（0=永不清理） */
export function updateLibraryConfig(
  id: number,
  patch: { untilFound?: number; recentLimit?: number; detailCacheDays?: number },
): Promise<{
  ok: boolean
  config: { untilFound: number; recentLimit: number; detailCacheDays: number }
}> {
  return fetch(`${BASE}/libraries/${id}/config`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  }).then(async (r) => {
    if (!r.ok) {
      const error = (await r.json()) as { error?: unknown }
      throw new Error(typeof error.error === 'string' ? error.error : `API /libraries/${id}/config → ${r.status}`)
    }
    return r.json() as Promise<{
      ok: boolean
      config: { untilFound: number; recentLimit: number; detailCacheDays: number }
    }>
  })
}

/**
 * 删除照片库（仅本地；云端 iCloud 原片不受影响）。
 * removePhotos=true 时连同本地已下载照片副本一起删，否则仅删注册 + 缓存。
 */
export function deleteLibrary(
  id: number,
  removePhotos: boolean,
): Promise<{ ok: boolean; activeId: number | null; remaining: number }> {
  return fetch(`${BASE}/libraries/${id}`, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ removePhotos }),
  }).then(async (r) => {
    if (!r.ok) {
      const error = (await r.json()) as { error?: unknown }
      throw new Error(typeof error.error === 'string' ? error.error : `API /libraries/${id} DELETE → ${r.status}`)
    }
    return r.json() as Promise<{ ok: boolean; activeId: number | null; remaining: number }>
  })
}
