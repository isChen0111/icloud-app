/**
 * 照片库域：列表、建库、切库、改配置、删库。
 */
import type { LibrariesResult, LibraryInfo } from '../types'
import { del, get, patch as patchJson, post } from './http.js'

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
  return patchJson(`/libraries/${id}/active`, {})
}

/** 更新单库参数：untilFound（增量连续 N 个已存在则停）/ recentLimit（0=全量不限）/ detailCacheDays（0=永不清理） */
export function updateLibraryConfig(
  id: number,
  next: { untilFound?: number; recentLimit?: number; detailCacheDays?: number },
): Promise<{
  ok: boolean
  config: { untilFound: number; recentLimit: number; detailCacheDays: number }
}> {
  return patchJson(`/libraries/${id}/config`, next)
}

/**
 * 删除照片库（仅本地；云端 iCloud 原片不受影响）。
 * removePhotos=true 时连同本地已下载照片副本一起删，否则仅删注册 + 缓存。
 */
export function deleteLibrary(
  id: number,
  removePhotos: boolean,
): Promise<{ ok: boolean; activeId: number | null; remaining: number }> {
  return del(`/libraries/${id}`, { removePhotos })
}
