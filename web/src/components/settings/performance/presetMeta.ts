import type { PerformancePreset } from '../../../types'

export const PRESET_ORDER: PerformancePreset[] = ['auto', 'conservative', 'performance']

export const PRESET_META: Record<
  PerformancePreset,
  { label: string; badge: string; desc: string; nav: string }
> = {
  auto: {
    label: '自动',
    nav: '自动',
    badge: '推荐',
    desc: '按本机硬件自动推导并发预算，采样健康时逐步将共享并发池提升至最大上限；适合日常使用与全量同步。',
  },
  conservative: {
    label: '保守',
    nav: '保守',
    badge: '低占用',
    desc: '降低 CPU 占用，为桌面与其他程序保留余量；共享并发池上限比总并发预算少 1，为视口缩略图预留 1 个并发槽位。',
  },
  performance: {
    label: '性能',
    nav: '性能',
    badge: '高吞吐',
    desc: '适合全量同步或批量导入：总并发预算放宽 1 档，共享并发池从更高初始值起步，批量处理更快。',
  },
}
