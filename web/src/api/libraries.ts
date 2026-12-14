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
 * 转移库归属（S6）：把整个库换到另一个账号名下。
 *
 * **不删也不搬任何文件**——照片、缩略图缓存、`library.db`、iCloud 登录状态全部原地不动，
 * 后端只改 `libraries.owner_user_id` 一个字段。与删库是两件事，别混用。
 *
 * 后端会拦三种情况（前端不预判，避免两边口径不一致）：
 *   - 409 `ALREADY_OWNER`：这个库本来就在目标名下；
 *   - 409 `LIBRARY_IS_MOUNTED`：它是当前激活库，要先在「照片库管理」里切走；
 *   - 409 `LIBRARY_NAME_TAKEN`：目标名下已有同名库，得先改名。
 */
export function transferLibrary(
  id: number,
  toUserId: number,
): Promise<{ library: { id: number; name: string; owner: { id: number; username: string } } }> {
  return post(`/libraries/${id}/transfer`, { toUserId })
}

/**
 * 删除照片库（仅本地）。
 *
 * `removePhotos=true` 时连同照片根整棵删除，否则仅删注册 + 缓存。
 *
 * **`confirmImportLoss` 不是可选的礼貌参数**：库里的导入照片（`source='import'`）
 * 云端没有原件，删了就永久没了。后端在「勾了删照片」且「库里还有导入资产」时
 * 会回 409 `IMPORT_ASSETS_WILL_BE_LOST`，必须带上这个确认位再发一次才真的删。
 * 前端不预先算这个布尔值——由后端数，避免两边口径不一致。
 */
export function deleteLibrary(
  id: number,
  removePhotos: boolean,
  confirmImportLoss = false,
): Promise<{ ok: boolean; activeId: number | null; remaining: number }> {
  return del(`/libraries/${id}`, { removePhotos, confirmImportLoss })
}
