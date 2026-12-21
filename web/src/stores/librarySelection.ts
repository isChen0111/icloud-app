/**
 * 当前浏览器选中的照片库（多库运行时，2026-12-17）
 *
 * 切库是纯前端视图切换：
 *   - 不再调后端切库接口，也不停 watcher / 清队列 / 关 DB；
 *   - 选择结果保存在本浏览器 localStorage，并写入 plib_lib cookie 作为所有
 *     「按库作用域」HTTP 请求（/api/stats、/api/assets、/api/clouddiff 等）的显式库提示；
 *   - 同步更新缩略图 URL 的库作用域（setThumbLibrary），避免旧库 id 发请求。
 *
 * 注意：这里只影响本浏览器；另一个浏览器可同时选中别的库，互不干扰。
 */
import { ref } from 'vue'
import { setThumbLibrary } from '../api/media'

const STORAGE_KEY = 'plib_selected_library'
const COOKIE_KEY = 'plib_lib'
const COOKIE_MAX_AGE = 60 * 60 * 24 * 365

function readStored(): number | null {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(STORAGE_KEY) : null
    if (!raw) return null
    const id = Number(raw)
    return Number.isInteger(id) && id > 0 ? id : null
  } catch {
    return null
  }
}

function writeCookie(id: number | null): void {
  if (typeof document === 'undefined') return
  if (id === null) {
    document.cookie = `${COOKIE_KEY}=; path=/; max-age=0; SameSite=Lax`
    return
  }
  document.cookie = `${COOKIE_KEY}=${id}; path=/; max-age=${COOKIE_MAX_AGE}; SameSite=Lax`
}

/** 响应式当前选中库 id（null = 尚未选择/无库） */
export const selectedLibraryId = ref<number | null>(readStored())

/** 选中某个库（纯前端）；传 null 清空选择（删除最后一个库时） */
export function setSelectedLibrary(id: number | null): void {
  selectedLibraryId.value = id
  try {
    if (typeof localStorage !== 'undefined') {
      if (id === null) localStorage.removeItem(STORAGE_KEY)
      else localStorage.setItem(STORAGE_KEY, String(id))
    }
  } catch {
    // 隐私模式禁用 localStorage：cookie 仍可工作，忽略
  }
  writeCookie(id)
  setThumbLibrary(id)
}

/** 从候选库列表里校正选择：保留仍存在的选择，否则选第一个；返回最终 id */
export function ensureSelectedLibrary(ids: number[]): number | null {
  const cur = selectedLibraryId.value
  const next = cur !== null && ids.includes(cur) ? cur : (ids[0] ?? null)
  setSelectedLibrary(next)
  return next
}
