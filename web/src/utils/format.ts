/**
 * 时间/数值格式化工具（详情页顶栏 + 信息面板共用）
 *
 * dateTaken 是 ISO8601（扫描时已归一化，如 "2025-02-17T18:55:12+08:00"），
 * new Date() 解析后按本地时区显示，保证与拍摄当地感受一致。
 */

const WEEK = ['日', '一', '二', '三', '四', '五', '六']

/**
 * 解析「壁钟时间」数字（不经过查看者时区换算）。
 * 日期解析口径已统一为运行机器本地时区，展示时应直接显示字符串里的年月日时分，
 * 而不是再用 new Date(iso) 转成浏览器所在时区（跨时区查看会整体偏移）。
 */
function parseWallClock(iso: string): {
  y: number
  mo: number
  d: number
  h: number
  mi: number
  weekday: number
} | null {
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/)
  if (m) {
    const y = Number(m[1])
    const mo = Number(m[2])
    const d = Number(m[3])
    const h = Number(m[4])
    const mi = Number(m[5])
    const weekday = new Date(Date.UTC(y, mo - 1, d)).getUTCDay()
    return { y, mo, d, h, mi, weekday }
  }
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return null
  return {
    y: d.getFullYear(),
    mo: d.getMonth() + 1,
    d: d.getDate(),
    h: d.getHours(),
    mi: d.getMinutes(),
    weekday: d.getDay(),
  }
}

/** 顶栏短格式："2026年8月31日 15:45"（对齐 iCloud 顶栏） */
export function formatTakenShort(iso: string): string {
  const d = parseWallClock(iso)
  if (!d) return iso
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.y}年${d.mo}月${d.d}日 ${p(d.h)}:${p(d.mi)}`
}

/** 信息面板完整格式："2026年8月31日 星期一 15:45"（对齐 iCloud 信息面板） */
export function formatTakenFull(iso: string): string {
  const d = parseWallClock(iso)
  if (!d) return iso
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.y}年${d.mo}月${d.d}日 星期${WEEK[d.weekday]} ${p(d.h)}:${p(d.mi)}`
}

/**
 * 日期跨度（照片墙顶部吸顶指示器，对标 iCloud GridHeader 的日期范围显示）。
 * 输入视口内首张与末张资产的 dateTaken（ISO8601）。
 * **照片墙为倒序流（上新下旧）**，因此保持传入顺序直出（新 → 旧），
 * 例如 "2021年5月30日 - 5月11日"；同年省略第二个年份，跨年补全：
 *   同年       "2021年5月30日 - 5月11日" / "2021年4月22日 - 4月30日"
 *   跨年       "2026年1月2日 - 2025年12月31日"
 *   同一天     "2021年4月22日"
 * 解析失败时原样返回 isoA（前端兜底，不抛错）。
 */
export function formatDateRange(isoA: string, isoB: string): string {
  const a = parseWallClock(isoA)
  const b = parseWallClock(isoB)
  if (!a || !b) return isoA
  const y1 = a.y
  const m1 = a.mo
  const d1 = a.d
  const y2 = b.y
  const m2 = b.mo
  const d2 = b.d
  if (y1 === y2 && m1 === m2 && d1 === d2) return `${y1}年${m1}月${d1}日`
  if (y1 === y2) return `${y1}年${m1}月${d1}日 - ${m2}月${d2}日`
  return `${y1}年${m1}月${d1}日 - ${y2}年${m2}月${d2}日`
}

/**
 * 月份区间（照片墙月份头行标签，倒序流新 → 旧）：
 * 跨行切片下某月组的尾行可能混入相邻月资源，标签需反映该组真实月份范围。
 *   同月       "2021年4月"
 *   同年跨月   "2021年4月-3月"（省略第二个年份）
 *   跨年       "2022年1月-2021年12月"
 */
export function formatMonthRange(ymStart: string, ymEnd: string): string {
  const [y1, m1] = ymStart.split('-')
  const [y2, m2] = ymEnd.split('-')
  if (ymStart === ymEnd) return `${Number(y1)}年${Number(m1)}月`
  if (y1 === y2) return `${Number(y1)}年${Number(m1)}月-${Number(m2)}月`
  return `${Number(y1)}年${Number(m1)}月-${Number(y2)}年${Number(m2)}月`
}

/** 文件大小："1.3 MB" / "45.2 MB" / "2.1 GB" */
export function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '—'
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`
}

/** 快门："1/25 秒"（<1s）或 "2 秒"（>=1s） */
export function formatShutter(seconds: number | null): string {
  if (seconds == null) return ''
  if (seconds >= 1) return `${seconds} 秒`
  const den = Math.round(1 / seconds)
  return `1/${den} 秒`
}

/** 光圈："f2.4" */
export function formatAperture(f: number | null): string {
  if (f == null) return ''
  return `f${f}`
}

/** 曝光补偿："-1 ev" / "+0.5 ev" */
export function formatExposureBias(ev: number | null): string {
  if (ev == null) return ''
  return `${ev > 0 ? '+' : ''}${ev} ev`
}

/** 码率（bps）→ "8.5 Mbps" */
export function formatBitRate(bps: number | null): string {
  if (bps == null || bps <= 0) return ''
  return `${(bps / 1e6).toFixed(1)} Mbps`
}

/** 时长："0:42" / "12:34" / "1:02:03"（≥1h 显示小时） */
export function formatDuration(seconds: number | null): string {
  if (seconds == null) return ''
  const h = Math.floor(seconds / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  const s = Math.floor(seconds % 60)
  const ss = String(s).padStart(2, '0')
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${ss}`
  return `${m}:${ss}`
}

/** 像素行："3024 × 4032" */
export function formatPixels(w: number | null, h: number | null): string {
  if (w == null || h == null) return ''
  return `${w} × ${h}`
}
