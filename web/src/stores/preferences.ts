/**
 * Pinia Store：显示偏好（缩略图列数，照片墙 / 搜索共享）
 *
 * 设计：
 *  - 列数持久化到 localStorage（key: 'icloud-app-thumb-cols'），刷新保持
 *  - thumbnailCols：GridScroller 的缩略图列数档位提升到这里——照片墙与搜索结果
 *    共用同一列数（搜索态工具栏也有滑块，改一处两处同时变）
 */
import { defineStore } from 'pinia'
import { ref, watch } from 'vue'

const THUMB_KEY = 'icloud-app-thumb-cols'

/** 读取上次列数；非法值回退默认 8（对标 iCloud 默认 8 列） */
function readStoredCols(): number {
  try {
    const v = Number(localStorage.getItem(THUMB_KEY))
    return Number.isInteger(v) && v >= 4 && v <= 12 ? v : 8
  } catch {
    return 8
  }
}

export const usePreferencesStore = defineStore('preferences', () => {
  /** 缩略图列数（照片墙 + 搜索共用，持久化；GridScroller 滑块读写） */
  const thumbnailCols = ref<number>(readStoredCols())

  watch(thumbnailCols, (v) => {
    try {
      localStorage.setItem(THUMB_KEY, String(v))
    } catch {
      /* 存储不可用则忽略：本次会话内仍生效 */
    }
  })

  return { thumbnailCols }
})
