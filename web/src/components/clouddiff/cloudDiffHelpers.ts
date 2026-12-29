import type { CloudOnlyItem, LocalOnlyItem, ReviewItem } from '../../types'

export type DiffItem = CloudOnlyItem | LocalOnlyItem | ReviewItem

export function isReview(item: DiffItem): item is ReviewItem {
  return 'reason' in item
}

export function isLocalOnly(item: DiffItem): item is LocalOnlyItem {
  return 'dateTaken' in item
}

export function formatBytes(bytes: number): string {
  if (!bytes) return '0 B'
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`
}

export function formatTime(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return d.toLocaleString('zh-CN', { hour12: false })
}

export function reasonLabel(reason: ReviewItem['reason']): string {
  if (reason === 'dir-drift') return '目录漂移'
  if (reason === 'duplicate') return '同名多份'
  return '实况缺件'
}
