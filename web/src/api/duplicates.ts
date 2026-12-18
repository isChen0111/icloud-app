/**
 * 重复项域（3.5-15）
 *
 * 语义注意：标记 / 忽略都**不删文件**。真正的删除仍走 `deleteAssets`（那条路径有
 * 云端三键复核与本机校验），这里故意不提供「顺手删掉」的快捷方式。
 */
import type { DuplicateCountSummary, DuplicateCounts, DuplicateReview } from '../types'
import { del, get, post } from './http.js'

/** 待确认 / 已确认 / 已忽略三段一次取回（重复弹窗使用；传 libId 显式指定库） */
export function fetchDuplicates(libId?: number): Promise<DuplicateReview> {
  return get(libId != null ? `/duplicates?lib=${libId}` : '/duplicates')
}

/** 只要三个计数（顶栏提示、设置页卡片使用，不拉完整列表） */
export function fetchDuplicateCounts(libId?: number): Promise<DuplicateCountSummary> {
  return get(libId != null ? `/duplicates/counts?lib=${libId}` : '/duplicates/counts')
}

/** 把 `dupId` 标为 `keepId` 的重复项：`dupId` 从照片墙隐藏 */
export function markDuplicate(dupId: number, keepId: number): Promise<DuplicateCounts> {
  return post(`/duplicates/${dupId}`, { keepId })
}

/** 解除标记：照片墙立刻恢复显示 */
export function unmarkDuplicate(dupId: number): Promise<DuplicateCounts> {
  return del(`/duplicates/${dupId}`, {})
}

/** 判断「不是重复」：以后不再列出（照片保持原样） */
export function ignoreDuplicate(dupId: number): Promise<DuplicateCounts> {
  return post(`/duplicates/${dupId}/ignore`, {})
}

/** 取消「不是重复」：重新列回待确认 */
export function unignoreDuplicate(dupId: number): Promise<DuplicateCounts> {
  return del(`/duplicates/${dupId}/ignore`, {})
}
