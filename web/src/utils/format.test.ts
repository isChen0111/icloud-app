/**
 * `utils/format.ts` 的用例（阶段 5-1）
 *
 * 全是纯函数，但全是**会被人截图对比的地方**（详情页顶栏、信息面板、照片墙吸顶日期条）。
 * 用例一律用「不带时区偏移」的 ISO 串（`2025-02-17T18:55:12`），`new Date()` 按本地时区解析、
 * `getHours()` 取回同一个数字，所以断言与运行机器的时区无关。
 *
 * 每条用例后面都写清「为什么是这个值」——这类函数的失败方式不是崩溃，
 * 而是悄悄少一个零、少一个「0」，没人会在代码里发现。
 */
import { describe, expect, test } from 'vitest'
import {
  formatAperture,
  formatBitRate,
  formatBytes,
  formatDateRange,
  formatDuration,
  formatExposureBias,
  formatMonthRange,
  formatPixels,
  formatShutter,
  formatTakenFull,
  formatTakenShort,
} from './format'

describe('拍摄时间', () => {
  test('短格式：月/日不补零，时/分补零', () => {
    expect(formatTakenShort('2025-02-17T18:55:12')).toBe('2025年2月17日 18:55')
    expect(formatTakenShort('2025-02-07T09:05:00')).toBe('2025年2月7日 09:05')
  })

  test('完整格式带星期，且与短格式同源', () => {
    // 2025-02-17 是星期一
    expect(formatTakenFull('2025-02-17T18:55:12')).toBe('2025年2月17日 星期一 18:55')
    expect(formatTakenFull('2025-02-16T00:00:00')).toBe('2025年2月16日 星期日 00:00')
  })

  test('解析不了就原样返回，不抛错也不显示 Invalid Date', () => {
    expect(formatTakenShort('not-a-date')).toBe('not-a-date')
    expect(formatTakenFull('')).toBe('')
  })
})

describe('日期跨度（照片墙吸顶条，倒序流新 → 旧）', () => {
  test('同一天只写一个日期', () => {
    expect(formatDateRange('2021-04-22T10:00:00', '2021-04-22T08:00:00')).toBe('2021年4月22日')
  })

  test('同年省略第二个年份', () => {
    expect(formatDateRange('2021-05-30T10:00:00', '2021-05-11T08:00:00')).toBe('2021年5月30日 - 5月11日')
  })

  test('跨年补全年份', () => {
    expect(formatDateRange('2026-01-02T10:00:00', '2025-12-31T08:00:00')).toBe(
      '2026年1月2日 - 2025年12月31日',
    )
  })

  test('任一端解析失败退回第一个入参（前端兜底）', () => {
    expect(formatDateRange('2021-05-30T10:00:00', 'oops')).toBe('2021-05-30T10:00:00')
  })
})

describe('月份区间（月份头行标签）', () => {
  test('同月', () => {
    expect(formatMonthRange('2021-04', '2021-04')).toBe('2021年4月')
  })

  test('同年跨月：只在前面写年份，月份不带前导零', () => {
    expect(formatMonthRange('2021-04', '2021-03')).toBe('2021年4月-3月')
  })

  test('跨年：两边都写年份', () => {
    expect(formatMonthRange('2022-01', '2021-12')).toBe('2022年1月-2021年12月')
  })
})

describe('文件大小', () => {
  test('0 与负数显示破折号，而不是「0 KB」', () => {
    // 后端对没算过大小的老库回 0；显示 0 KB 会让人以为文件是空的
    expect(formatBytes(0)).toBe('—')
    expect(formatBytes(-1)).toBe('—')
  })

  test('阈值切换：KB 取整、MB 一位小数、GB 两位小数', () => {
    expect(formatBytes(500 * 1024)).toBe('500 KB')
    expect(formatBytes(1024 * 1024 - 1)).toBe('1024 KB') // 差 1 字节进 MB，取整会进位
    expect(formatBytes(1024 * 1024)).toBe('1.0 MB')
    expect(formatBytes(Math.round(45.2 * 1024 * 1024))).toBe('45.2 MB')
    expect(formatBytes(2.1 * 1024 * 1024 * 1024)).toBe('2.10 GB')
  })
})

describe('EXIF 字段', () => {
  test('快门：不足 1 秒写分数，1 秒以上写秒', () => {
    expect(formatShutter(null)).toBe('')
    expect(formatShutter(0.04)).toBe('1/25 秒')
    expect(formatShutter(1)).toBe('1 秒')
    expect(formatShutter(2)).toBe('2 秒')
  })

  test('光圈：没有 f/ 斜杠（对齐 iCloud 的写法）', () => {
    expect(formatAperture(null)).toBe('')
    expect(formatAperture(2.4)).toBe('f2.4')
  })

  test('曝光补偿：正数补 +，0 不补', () => {
    expect(formatExposureBias(null)).toBe('')
    expect(formatExposureBias(0)).toBe('0 ev')
    expect(formatExposureBias(0.5)).toBe('+0.5 ev')
    expect(formatExposureBias(-1)).toBe('-1 ev')
  })

  test('码率：0 与缺失都返回空串', () => {
    expect(formatBitRate(null)).toBe('')
    expect(formatBitRate(0)).toBe('')
    expect(formatBitRate(8_500_000)).toBe('8.5 Mbps')
  })

  test('像素：任一边缺失就整条不显示', () => {
    expect(formatPixels(null, 4032)).toBe('')
    expect(formatPixels(3024, null)).toBe('')
    expect(formatPixels(3024, 4032)).toBe('3024 × 4032')
  })
})

describe('时长', () => {
  test('不足 1 小时只有分:秒', () => {
    expect(formatDuration(42)).toBe('0:42')
    expect(formatDuration(754)).toBe('12:34')
  })

  test('到小时补成 h:mm:ss', () => {
    expect(formatDuration(3723)).toBe('1:02:03')
  })

  test('缺失返回空串', () => {
    expect(formatDuration(null)).toBe('')
  })
})
