/**
 * 运行态与系统能力：库统计（含扫描进度）、环境能力位、详情大图缓存治理。
 */
import type { DetailCacheStats, EnvInfo, Stats } from '../types'
import { get, post } from './http.js'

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
/* ============ 详情大图缓存治理 ============ */

/** 统计（张数 / 字节 / 保留天数）。随库变化，所以调用方要在切库后重新拉。 */
export function fetchDetailCacheStats(): Promise<DetailCacheStats> {
  return get('/thumb-cache/detail')
}

/**
 * 立即清理详情大图缓存。
 *
 * `all: true` 用于「永不自动清理」档位：那时按保留期没有可删对象，
 * 后端会把窗口收到 1 天（今天打开过的仍保留），等价于「清掉其余所有」。
 */
export function cleanupDetailCache(
  opts: { all?: boolean } = {},
): Promise<{
  removed: number
  freedBytes: number
  failed: number
  retainDays: number
  all: boolean
  after: DetailCacheStats
}> {
  return post('/thumb-cache/detail/cleanup', { all: opts.all === true })
}
