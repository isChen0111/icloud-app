/**
 * 云端删除等待提示文案与结果说明：
 * - 等待 30 秒后原地更新为“可能正在重扫”，给出 3–5 分钟预期与“无需重复点击/关闭页面不中断后台”的说明；
 * - 结果里有 cloud='missing' 时才说明触发过全库重扫。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DeleteAssetOutcome } from '../api/assets'
import { toast, toastItems } from '../stores/toast'
import {
  CLOUD_DELETE_HINT_DELAY_MS,
  CLOUD_DELETE_RESCAN_HINT_DETAIL,
  cloudDeleteRescanHintMessage,
  cloudDeleteRescanResultDetail,
  scheduleCloudDeleteHint,
} from './cloudDeleteNotice'

function outcome(cloud: DeleteAssetOutcome['cloud']): DeleteAssetOutcome {
  return {
    id: 1,
    filename: 'IMG_0001.JPG',
    source: 'icloud',
    local: 'deleted',
    cloud,
  }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('cloudDeleteNotice', () => {
  it('等待提示说明可能正在重扫及预计耗时，并解释无需重复点击、关闭页面不中断后台', () => {
    const message = cloudDeleteRescanHintMessage()
    expect(message).toContain('30 秒')
    expect(message).toContain('可能正在重扫 iCloud 相册')
    expect(message).toContain('通常需要 3–5 分钟')
    expect(message).not.toContain('请勿')
    expect(CLOUD_DELETE_RESCAN_HINT_DETAIL).toContain('无需重复点击')
    expect(CLOUD_DELETE_RESCAN_HINT_DETAIL).toContain('关闭页面不会中断后台删除，但会错过完成通知')
  })

  it('结果说明只在存在云端未找到匹配时出现，并给出条数与无需重复删除建议', () => {
    expect(cloudDeleteRescanResultDetail(undefined)).toBeNull()
    expect(cloudDeleteRescanResultDetail([outcome('deleted')])).toBeNull()
    expect(cloudDeleteRescanResultDetail([outcome('missing'), outcome('ambiguous')])).toBe(
      '本次有 1 条在云端未找到匹配，触发了 iCloud 全库重扫，因此耗时较长；对应条目已按“云端本来就没有”处理，无需重复删除。',
    )
    const two = cloudDeleteRescanResultDetail([outcome('missing'), outcome('missing')])
    expect(two).toContain('本次有 2 条')
  })

  it('30 秒后才更新 loading 通知，取消后不再更新', () => {
    vi.useFakeTimers()
    const first = toast.loading('正在删除 1 项…')
    const cancelFirst = scheduleCloudDeleteHint(first)
    vi.advanceTimersByTime(CLOUD_DELETE_HINT_DELAY_MS - 1)
    expect(toastItems.value.find((t) => t.id === first)?.message).toBe('正在删除 1 项…')
    vi.advanceTimersByTime(1)
    const updated = toastItems.value.find((t) => t.id === first)
    expect(updated?.message).toContain('可能正在重扫 iCloud 相册')
    expect(updated?.detail).toBe(CLOUD_DELETE_RESCAN_HINT_DETAIL)
    cancelFirst()
    toast.dismiss(first)

    const second = toast.loading('正在删除 1 项…')
    const cancelSecond = scheduleCloudDeleteHint(second)
    cancelSecond()
    vi.advanceTimersByTime(CLOUD_DELETE_HINT_DELAY_MS)
    expect(toastItems.value.find((t) => t.id === second)?.message).toBe('正在删除 1 项…')
    toast.dismiss(second)
  })
})
