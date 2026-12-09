/**
 * 资产索引工具：从「已加载的页」里按 id 找资产。
 *
 * 为什么需要它：删除确认弹窗要统计「选中项里有几个在云端目录」，
 * 而 `source` 只存在于打开那一刻的快照里。用户只能选中看得见的项，
 * 所以遍历已加载的页就能找全；找不到的按「未知来源」处理（调用方保守按云端算）。
 *
 * 抽成共享函数而不是在两个 store 里各写一份：照片墙与搜索结果两个数据源
 * 用的是同一套页结构与同一份判定口径，复制两份迟早会分叉。
 */
import type { AssetDto } from '../api/client'

/** 从若干「页」里按 id 收集资产；找不到的不会出现在结果里 */
export function findAssetsByIds(
  pages: Map<number, AssetDto[]>,
  ids: number[],
): Map<number, AssetDto> {
  const want = new Set(ids)
  const out = new Map<number, AssetDto>()
  if (want.size === 0) return out
  for (const arr of pages.values()) {
    for (const a of arr) {
      if (want.has(a.id)) out.set(a.id, a)
    }
    if (out.size === want.size) break
  }
  return out
}
