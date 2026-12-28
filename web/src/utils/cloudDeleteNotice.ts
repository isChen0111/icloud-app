/**
 * 照片墙 / 详情页云端删除的等待提示与结果说明。
 *
 * 背景：icloudpd 的 --delete-list 在清单里有条目匹配不上时，会自动重扫整个云端相册，
 * 耗时可能从十几秒变成 3–5 分钟。icloudpd 没有实时「开始重扫」信号，因此：
 *   - 等待超过 30 秒时把 loading 通知原地更新为「可能正在重扫」的提醒，说明通常需要 3–5 分钟；
 *   - 请求结束后若结果的 outcomes 里确实有 cloud='missing'，再明确说明本次触发过全库重扫。
 */
import type { DeleteAssetOutcome } from '../api/assets'
import { toast } from '../stores/toast'

/** 等待多久后切换为「可能正在重扫」提示 */
export const CLOUD_DELETE_HINT_DELAY_MS = 30_000

export function cloudDeleteRescanHintMessage(elapsedSeconds = CLOUD_DELETE_HINT_DELAY_MS / 1000): string {
  return `云端仍在处理（已等待 ${elapsedSeconds} 秒）：可能正在重扫 iCloud 相册，通常需要 3–5 分钟，请耐心等待…`
}

export const CLOUD_DELETE_RESCAN_HINT_DETAIL =
  '如果清单里有照片在云端找不到匹配（例如已在手机端删除或改动），icloudpd 会自动重扫整个云端相册，因此会比平时慢。完成后会自动提示结果，无需重复点击；关闭页面不会中断后台删除，但会错过完成通知。'

/**
 * 结果回来后，若本次确实有云端未找到匹配的条目，生成耗时说明。
 * 没有 missing（全是已删/其它失败/只删本机）时返回 null，不打扰用户。
 */
export function cloudDeleteRescanResultDetail(outcomes?: DeleteAssetOutcome[]): string | null {
  const missing = (outcomes ?? []).filter((o) => o.cloud === 'missing').length
  if (missing === 0) return null
  return `本次有 ${missing} 条在云端未找到匹配，触发了 iCloud 全库重扫，因此耗时较长；对应条目已按“云端本来就没有”处理，无需重复删除。`
}

/** 启动等待提示定时器：30 秒后原地更新 loading 通知；返回取消函数（请求结束/失败时调用） */
export function scheduleCloudDeleteHint(toastId: number): () => void {
  const timer = window.setTimeout(() => {
    toast.update(toastId, {
      message: cloudDeleteRescanHintMessage(),
      detail: CLOUD_DELETE_RESCAN_HINT_DETAIL,
    })
  }, CLOUD_DELETE_HINT_DELAY_MS)
  return () => window.clearTimeout(timer)
}
