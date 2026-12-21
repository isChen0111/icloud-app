/**
 * 运行态与系统能力：库统计（含扫描进度）、环境能力位、详情大图缓存治理。
 */
import type {
  DetailCacheStats,
  EnvInfo,
  PerformancePreset,
  PerformancePresetSummary,
  ResourceSnapshot,
  Stats,
} from '../types'
import { get, patch, post } from './http.js'

/** 库统计（也返回扫描进度） */
export function fetchStats(): Promise<Stats> {
  return get<Stats>('/stats')
}

/**
 * 运行环境能力位：本机访问才有「本机迁移」（后端直读本机磁盘）。
 * 远程访问时后端还会对 scan 接口直接 403，这里只是用来提前收起入口。
 */
export function fetchEnv(): Promise<EnvInfo> {
  return get<EnvInfo>('/env')
}

/* ============ 性能与资源预设（机器级全局设置） ============ */

export interface PerformanceState {
  preset: PerformancePreset
  resources: ResourceSnapshot
  /** 三档预设在当前本机硬件下的预算摘要（由后端统一计算） */
  presets: PerformancePresetSummary[]
}

/** 读取当前性能预设与资源画像快照 */
export function fetchPerformance(): Promise<PerformanceState> {
  return get<PerformanceState>('/performance')
}

/** 切换性能预设（仅超管；服务端写入 meta.db 并立即生效） */
export function updatePerformancePreset(preset: PerformancePreset): Promise<PerformanceState> {
  return patch<PerformanceState>('/performance', { preset })
}
/* ============ 详情大图缓存治理 ============ */

/** 统计（张数 / 字节 / 保留天数）。显式传 libId 走 ?lib= 库上下文，避免依赖浏览器 cookie 时序。 */
export function fetchDetailCacheStats(libId?: number): Promise<DetailCacheStats> {
  return get(libId != null ? `/thumb-cache/detail?lib=${libId}` : '/thumb-cache/detail')
}

/**
 * 立即清理详情大图缓存。
 *
 * `all: true` 用于「永不自动清理」档位：那时按保留期没有可删对象，
 * 后端会把窗口收到 1 天（今天打开过的仍保留），等价于「清掉其余所有」。
 */
export function cleanupDetailCache(
  opts: { all?: boolean } = {},
  libId?: number,
): Promise<{
  removed: number
  freedBytes: number
  failed: number
  retainDays: number
  all: boolean
  after: DetailCacheStats
}> {
  const qs = libId != null ? `?lib=${libId}` : ''
  return post(`/thumb-cache/detail/cleanup${qs}`, { all: opts.all === true })
}
