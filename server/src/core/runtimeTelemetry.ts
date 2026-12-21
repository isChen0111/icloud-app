/**
 * 运行期遥测采样小工具（CPU 使用率 / 可用内存 / 进程 RSS / 事件循环延迟换算）。
 *
 * 说明：
 *   - CPU 使用率用两次 os.cpus() 累计时间的差值估算（Windows 上不能用 os.loadavg）；
 *   - 所有采样只读，不改动任何系统状态；
 *   - 纯函数导出以便单测不依赖真实机器负载。
 */
import os from 'node:os'

export interface CpuTimes {
  /** 所有逻辑核累计空闲时间（毫秒） */
  idle: number
  /** 所有逻辑核累计总时间（毫秒） */
  total: number
}

/** 读取当前累计 CPU 时间（用于相邻两次采样求差值） */
export function readCpuTimes(): CpuTimes {
  let idle = 0
  let total = 0
  try {
    for (const cpu of os.cpus()) {
      const t = cpu.times
      const cpuTotal = t.user + t.nice + t.sys + t.idle + t.irq
      idle += t.idle
      total += cpuTotal
    }
  } catch {
    // 极端情况下 os.cpus() 不可用：返回全 0，调用方按 null 处理
  }
  return { idle, total }
}

/** 根据前一次与当前累计时间计算 CPU 忙碌比例（0~1）；样本无效返回 null */
export function cpuBusyRatioBetween(prev: CpuTimes | null, curr: CpuTimes): number | null {
  if (!prev) return null
  const totalDelta = curr.total - prev.total
  if (!Number.isFinite(totalDelta) || totalDelta <= 0) return null
  const idleDelta = curr.idle - prev.idle
  if (!Number.isFinite(idleDelta)) return null
  const busy = 1 - idleDelta / totalDelta
  if (!Number.isFinite(busy)) return null
  return Math.max(0, Math.min(1, busy))
}

/** 可用内存比例（0~1）；读取失败返回 null */
export function freeMemoryRatioNow(): number | null {
  try {
    const total = os.totalmem()
    if (!Number.isFinite(total) || total <= 0) return null
    return Math.max(0, Math.min(1, os.freemem() / total))
  } catch {
    return null
  }
}

/** 当前 Node 进程 RSS（MB，保留 1 位小数） */
export function processRssMb(): number {
  try {
    return Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10
  } catch {
    return 0
  }
}

/** monitorEventLoopDelay 的 percentile 单位是纳秒，转毫秒并过滤无效值 */
export function eventLoopPercentileToMs(valueNs: number): number | null {
  if (!Number.isFinite(valueNs) || valueNs <= 0) return null
  return valueNs / 1e6
}
