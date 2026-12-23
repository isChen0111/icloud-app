/**
 * 本机资源画像与自适应并发预算
 *
 * 设计原则（2026-12-17 架构改造 / 2026-12-21 弹性调度升级）：
 *   硬件限制只决定「跑多快、同时跑几个」，不决定「谁能不能做」。
 *   所有并发预算与线程数都从这里统一推导，业务模块不再各自写死常量；
 *   2026-12-21 起缩略图与扫描共用一份「总计算预算 + 共享弹性池」，
 *   默认不固定预留交互额度：交互缩略图靠最高优先级拿下一个空位，后台任务把预算用满；
 *   `thumb.interactive` 配置保留，预留给以后动态保留交互额度或多用户公平调度升级。
 *   运行中只动态调整后台共享池额度，不抢占运行中任务。
 *
 * 参数选择参考：
 *   - Node 官方建议用 os.availableParallelism() 而不是 os.cpus().length 估算并行度；
 *   - 合成图片基准（server/scripts/bench-resource-scheduler.mjs）实测：6 核机器上
 *     sharp 单图 1 线程 × 4 个并发任务，吞吐约为 2 线程 × 2 个任务的 1.8 倍、
 *     约等于 2 线程 × 1 个后台任务的 3.5 倍，因此默认单图 1 线程、通过更多并发任务吃满核心；
 *   - 事件循环延迟用 perf_hooks.monitorEventLoopDelay() 观测；Windows 上不依赖 os.loadavg()，
 *     CPU 使用率由两次 os.cpus() 累计时间差估算。
 *
 * 所有预算都支持环境变量覆盖：
 *   RESOURCE_PROFILE=auto|low|medium|high
 *   THUMB_CONCURRENCY（总计算预算，兼容旧名；交互 + 扫描 + 后台缩略图同时运行上限）
 *   SCAN_CONCURRENCY / SCAN_WALK_CONCURRENCY / SCAN_STAT_CONCURRENCY / SCAN_PROBE_CONCURRENCY
 *   TASK_CONCURRENCY / HEAVY_CONCURRENCY
 */
import os from 'node:os'
import { monitorEventLoopDelay, type IntervalHistogram } from 'node:perf_hooks'
import {
  cpuBusyRatioBetween,
  eventLoopPercentileToMs,
  freeMemoryRatioNow,
  readCpuTimes,
  type CpuTimes,
} from './runtimeTelemetry.js'

export type ResourceTier = 'low' | 'medium' | 'high'

/**
 * 性能安全预设（全局设置，持久化在 meta.db 的 app_settings）：
 *   - auto         ：按本机硬件自动推导预算，日常默认；
 *   - conservative ：少占 CPU，给桌面/其他软件让路；总预算减 1，后台共享池上限再减 1（给交互留空位）；
 *   - performance  ：批量处理加速；总预算比自动放宽 1 档（最多用到「逻辑核数 - 1」，封顶 10），
 *                    共享池从高位起步；仍受自适应降载和重型/长任务安全阀保护。
 * 环境变量覆盖优先于预设（对应字段保持环境变量值）。
 */
export type PerformancePreset = 'auto' | 'conservative' | 'performance'
export const PERFORMANCE_PRESETS: readonly PerformancePreset[] = ['auto', 'conservative', 'performance']

export function isPerformancePreset(value: unknown): value is PerformancePreset {
  return value === 'auto' || value === 'conservative' || value === 'performance'
}

export interface ResourceProfile {
  tier: ResourceTier
  /** 逻辑 CPU 核数（os.availableParallelism） */
  cpuCores: number
  /** 物理内存总量（MB） */
  totalMemoryMb: number
  /** 给系统/UI 预留后用于媒体与后台任务的核数 */
  usableCores: number
  thumb: {
    /**
     * 总计算预算（交互缩略图 + 扫描 + 后台缩略图同时运行的任务总数上限）。
     * 字段保留 thumb 名称是为了兼容前端 /api/stats.resources 与既有测试；
     * 语义上已从「缩略图固定槽位」升级为「共享计算预算」。
     */
    total: number
    /**
     * 固定交互保留额度；默认 0 = 不固定保留（交互缩略图只靠最高优先级拿空位，
     * 后台可用满总预算）。字段与调度器预留能力保留，供以后动态保留或多用户升级。
     */
    interactive: number
    /** 共享弹性池初始值 / 下限 / 上限（扫描 + 后台缩略图共用，运行中按反馈调整） */
    backgroundInitial: number
    backgroundMin: number
    backgroundMax: number
    /** 单张图片 sharp/libvips 线程数（默认 1，通过更多并发任务吃满核心） */
    perJobThreads: number
  }
  heavy: {
    /** HEIC / 视频抽帧等重型解码同时运行数 */
    concurrency: number
    /** ffmpeg 每任务线程数：交互优先级高一些，后台低一些 */
    ffmpegThreadsInteractive: number
    ffmpegThreadsBackground: number
  }
  scan: {
    /** 全局同时运行的扫描任务数（跨库；同库仍串行） */
    maxConcurrent: number
    walkConcurrency: number
    statConcurrency: number
    probeConcurrency: number
  }
  tasks: {
    /** 同步/导入/云对齐/迁移等重任务全局同时运行数（跨库排队） */
    maxConcurrent: number
  }
  client: {
    /** 下发给前端的缩略图请求并发预算（还需受浏览器同源连接数约束） */
    thumbConcurrency: number
  }
  /** 应在启动 Node 进程前设置的 UV_THREADPOOL_SIZE（启动脚本/文档使用） */
  uvThreadpoolSize: number
  /** 被环境变量覆盖过的项，便于日志核对 */
  overrides: string[]
}

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n))
}

function tierOf(cpuCores: number, totalMemoryMb: number, envTier: string | undefined): ResourceTier {
  const v = (envTier ?? 'auto').toLowerCase()
  if (v === 'low' || v === 'medium' || v === 'high') return v
  if (cpuCores <= 4 || totalMemoryMb <= 8192) return 'low'
  if (cpuCores >= 12 && totalMemoryMb >= 32768) return 'high'
  return 'medium'
}

function detectCpuCores(): number {
  try {
    const n = os.availableParallelism?.()
    if (Number.isFinite(n) && n >= 1) return Math.floor(n)
  } catch {
    // 老版本 Node 没有 availableParallelism
  }
  return Math.max(1, os.cpus().length)
}

/**
 * 根据本机硬件推导资源画像。
 * 测试允许传 forceCores / forceMemoryMb 验证分档结果（不读真实机器）。
 */
export function detectResourceProfile(opts?: {
  cpuCores?: number
  totalMemoryMb?: number
  env?: NodeJS.ProcessEnv
  preset?: PerformancePreset
}): ResourceProfile {
  // 逐项显式读取 process.env：一是让默认运行路径一眼可见，二是让 docs:check 的
  // 「代码使用的环境变量必须出现在配置参考」校验能扫描到这些变量（动态 env[name] 扫不到）。
  // 单测传入 opts.env 时完全替换默认环境，避免受宿主机真实环境变量影响。
  const defaultEnv: NodeJS.ProcessEnv = {
    RESOURCE_PROFILE: process.env.RESOURCE_PROFILE,
    THUMB_CONCURRENCY: process.env.THUMB_CONCURRENCY,
    HEAVY_CONCURRENCY: process.env.HEAVY_CONCURRENCY,
    SCAN_CONCURRENCY: process.env.SCAN_CONCURRENCY,
    SCAN_WALK_CONCURRENCY: process.env.SCAN_WALK_CONCURRENCY,
    SCAN_STAT_CONCURRENCY: process.env.SCAN_STAT_CONCURRENCY,
    SCAN_PROBE_CONCURRENCY: process.env.SCAN_PROBE_CONCURRENCY,
    TASK_CONCURRENCY: process.env.TASK_CONCURRENCY,
  }
  const env = opts?.env ?? defaultEnv
  const cpuCores = opts?.cpuCores ?? detectCpuCores()
  const totalMemoryMb = opts?.totalMemoryMb ?? Math.floor(os.totalmem() / (1024 * 1024))
  const overrides: string[] = []
  const preset: PerformancePreset = opts?.preset ?? 'auto'

  const envTier = env.RESOURCE_PROFILE
  const tier = tierOf(cpuCores, totalMemoryMb, envTier)
  if (envTier && ['low', 'medium', 'high'].includes(envTier.toLowerCase())) {
    overrides.push(`RESOURCE_PROFILE=${tier}`)
  }

  const read = (name: string): number | undefined => {
    const raw = env[name]
    if (raw === undefined || raw === '') return undefined
    const n = Number(raw)
    if (!Number.isFinite(n) || n < 1) return undefined
    return Math.floor(n)
  }

  const usableCores = Math.max(1, cpuCores - (cpuCores > 4 ? 2 : 0))

  // 自动模式的硬件基准：单图 1 线程、并发任务数接近可用核数；低配受内存/核心限制压得更保守
  const autoTotal =
    tier === 'high'
      ? clamp(usableCores, 2, 8)
      : tier === 'medium'
        ? clamp(usableCores, 2, 6)
        : clamp(usableCores, 2, 3)
  const autoInitial = tier === 'low' ? 1 : 2
  const defaultHeavy = totalMemoryMb >= 16384 && cpuCores >= 8 ? 2 : 1
  const defaultScan = tier === 'low' ? 1 : 2
  const defaultTasks = tier === 'low' ? 1 : 2

  // 预设策略（在环境变量覆盖之前计算）：
  // - conservative：总预算 -1（最低 1）；后台共享池上限再 -1（给交互留 1 个空位）；扫描/长任务/重型各压到 1；
  // - performance ：总预算比自动 +1，但最多用到「逻辑核数 - 1」（留 1 核给系统/界面）且封顶 10；
  //                 共享池从 autoInitial + 1 起步，扫描/长任务/重型保持硬件默认。
  let presetTotal = autoTotal
  let presetInitial = autoInitial
  let presetScan = defaultScan
  let presetTasks = defaultTasks
  let presetHeavy = defaultHeavy
  let presetClientCap = 4
  if (preset === 'conservative') {
    presetTotal = Math.max(1, autoTotal - 1)
    presetInitial = 1
    presetScan = Math.min(defaultScan, 1)
    presetTasks = Math.min(defaultTasks, 1)
    presetHeavy = 1
    presetClientCap = 2
  } else if (preset === 'performance') {
    presetTotal = Math.min(Math.max(autoTotal, cpuCores - 1), autoTotal + 1, 10)
    presetInitial = autoInitial + 1
    presetClientCap = 4
  }

  const computeTotalOverride = read('THUMB_CONCURRENCY')
  const thumbTotal = computeTotalOverride ?? presetTotal
  if (computeTotalOverride !== undefined) overrides.push(`THUMB_CONCURRENCY=${computeTotalOverride}`)

  // 固定交互保留额度默认为 0：缩略图是「一次生成、长期复用」的集中重活，交互请求是
  // 脉冲型且缓存命中直出；总预算已扣掉系统/UI 预留（usableCores），全量同步/导入期间
  // 再固定空出额度会浪费吞吐。交互缩略图仍靠最高优先级在下一个空位插队。
  // 保留该字段与调度器预留能力，供以后按交互活跃度做动态保留或多用户公平调度升级。
  const interactive = 0

  // 共享弹性池（扫描 + 后台缩略图）：
  // - 自动 / 性能：共享池上限 = 总预算（全共享）；
  // - 保守：共享池上限 = 总预算 - 1（总预算 > 1 时），后台永远不占满总预算，留 1 格给交互请求。
  const backgroundMax = preset === 'conservative' && thumbTotal > 1 ? thumbTotal - 1 : thumbTotal
  const backgroundMin = 1
  const backgroundInitial = clamp(presetInitial, backgroundMin, backgroundMax)
  // 单图线程数固定为 1：基准实测多任务并行比单图多线程吞吐更高，且线程预算更容易计算；
  // 若将来某档位需要回退到 2，只改这里并跑基准即可。
  const perJobThreads = 1

  const heavyOverride = read('HEAVY_CONCURRENCY')
  const heavyConcurrency = heavyOverride ?? presetHeavy
  if (heavyOverride !== undefined) overrides.push(`HEAVY_CONCURRENCY=${heavyOverride}`)

  const ffmpegThreadsInteractive = clamp(Math.floor(cpuCores / 2), 1, 4)
  const ffmpegThreadsBackground = clamp(Math.floor(cpuCores / 4), 1, 2)

  const scanConcurrentOverride = read('SCAN_CONCURRENCY')
  const scanMaxConcurrent = scanConcurrentOverride ?? presetScan
  if (scanConcurrentOverride !== undefined) overrides.push(`SCAN_CONCURRENCY=${scanConcurrentOverride}`)

  const defaultWalk = clamp(cpuCores * 2, 4, 16)
  const defaultStat = clamp(cpuCores * 4, 8, 32)
  const defaultProbe = clamp(cpuCores, 2, 8)
  const walkOverride = read('SCAN_WALK_CONCURRENCY')
  const statOverride = read('SCAN_STAT_CONCURRENCY')
  const probeOverride = read('SCAN_PROBE_CONCURRENCY')
  const walkConcurrency = walkOverride ?? defaultWalk
  const statConcurrency = statOverride ?? defaultStat
  const probeConcurrency = probeOverride ?? defaultProbe
  if (walkOverride !== undefined) overrides.push(`SCAN_WALK_CONCURRENCY=${walkOverride}`)
  if (statOverride !== undefined) overrides.push(`SCAN_STAT_CONCURRENCY=${statOverride}`)
  if (probeOverride !== undefined) overrides.push(`SCAN_PROBE_CONCURRENCY=${probeOverride}`)

  const taskOverride = read('TASK_CONCURRENCY')
  const taskMaxConcurrent = taskOverride ?? presetTasks
  if (taskOverride !== undefined) overrides.push(`TASK_CONCURRENCY=${taskOverride}`)

  // 前端预算 = 后端缩略图总预算（自动/性能上限 4，保守上限 2；浏览器同源连接约 6：
  // 给 /api/stats 轮询、视频流等其他请求留余量）。
  const clientThumbConcurrency = clamp(Math.min(thumbTotal, presetClientCap), 1, presetClientCap)

  // libuv 线程池默认 4；按可用核数推导但不超过 16（内存/线程池上限经验值）
  const uvThreadpoolSize = clamp(Math.max(4, Math.floor(cpuCores * 2)), 4, 16)

  return {
    tier,
    cpuCores,
    totalMemoryMb,
    usableCores,
    thumb: {
      total: thumbTotal,
      interactive,
      backgroundInitial,
      backgroundMin,
      backgroundMax,
      perJobThreads,
    },
    heavy: {
      concurrency: heavyConcurrency,
      ffmpegThreadsInteractive,
      ffmpegThreadsBackground,
    },
    scan: {
      maxConcurrent: scanMaxConcurrent,
      walkConcurrency,
      statConcurrency,
      probeConcurrency,
    },
    tasks: { maxConcurrent: taskMaxConcurrent },
    client: { thumbConcurrency: clientThumbConcurrency },
    uvThreadpoolSize,
    overrides,
  }
}

/** 进程级单例：启动时检测一次，所有模块从这里读预算（测试可直接调用 detectResourceProfile 验证纯函数） */
export const resourceProfile: ResourceProfile = detectResourceProfile()

/** 当前生效的性能预设（默认 auto；启动时由持久化设置恢复，运行时可切换） */
let activePerformancePreset: PerformancePreset = 'auto'

export function getPerformancePreset(): PerformancePreset {
  return activePerformancePreset
}

/**
 * 按预设重算并原位覆盖进程级 `resourceProfile`：
 * 所有模块都持有同一个对象引用，因此 `resourceProfile.thumb.total` 等读取会立刻看到新值。
 * 不负责同步运行中的调度器/信号量——那是 core/performancePreset.ts 的职责。
 */
export function applyPerformancePresetToProfile(preset: PerformancePreset): ResourceProfile {
  const next = detectResourceProfile({ preset })
  Object.assign(resourceProfile, next)
  activePerformancePreset = preset
  return resourceProfile
}

export interface PerformancePresetSummary {
  id: PerformancePreset
  total: number
  sharedMin: number
  sharedMax: number
  sharedInitial: number
  scanMax: number
  tasks: number
  heavy: number
  client: number
}

/**
 * 三档预设在本机硬件（及环境变量覆盖）下各自的预算摘要。
 * 给设置页展示三张卡片的数字，避免前端重复实现后端公式导致口径漂移。
 */
export function performancePresetSummaries(): PerformancePresetSummary[] {
  return PERFORMANCE_PRESETS.map((id) => {
    const p = detectResourceProfile({ preset: id })
    return {
      id,
      total: p.thumb.total,
      sharedMin: p.thumb.backgroundMin,
      sharedMax: p.thumb.backgroundMax,
      sharedInitial: p.thumb.backgroundInitial,
      scanMax: p.scan.maxConcurrent,
      tasks: p.tasks.maxConcurrent,
      heavy: p.heavy.concurrency,
      client: p.client.thumbConcurrency,
    }
  })
}

/** 给 /api/stats 与日志的公开快照（不含内部实现细节） */
export function publicResourceSnapshot(): Record<string, unknown> {
  return {
    preset: activePerformancePreset,
    tier: resourceProfile.tier,
    cpuCores: resourceProfile.cpuCores,
    totalMemoryMb: resourceProfile.totalMemoryMb,
    usableCores: resourceProfile.usableCores,
    thumb: { ...resourceProfile.thumb },
    heavy: { ...resourceProfile.heavy },
    scan: { ...resourceProfile.scan },
    tasks: { ...resourceProfile.tasks },
    client: { ...resourceProfile.client },
    uvThreadpoolSize: resourceProfile.uvThreadpoolSize,
    overrides: [...resourceProfile.overrides],
  }
}

/**
 * 简单计数信号量：给「跨库长任务/重型解码」做全局限流。
 * 等待者按 FIFO 排队；只影响等待时间，不拒绝任务。
 * 上限可在运行中调整（性能预设切换）：调大立即唤醒等待者，调小不抢占运行中任务。
 */
export class Semaphore {
  private active = 0
  private _limit: number
  private readonly waiters: Array<() => void> = []

  constructor(limit: number) {
    const n = Number.isFinite(limit) ? Math.floor(limit) : 1
    this._limit = Math.max(1, n)
  }

  get limit(): number {
    return this._limit
  }

  get running(): number {
    return this.active
  }

  get waiting(): number {
    return this.waiters.length
  }

  /** 动态调整上限（最小 1）：升额立即唤醒排队者，降额等待运行中任务自然退出 */
  setLimit(next: number): void {
    if (!Number.isFinite(next)) return
    const value = Math.max(1, Math.floor(next))
    if (value === this._limit) return
    this._limit = value
    this.wakeWaiters()
  }

  private wakeWaiters(): void {
    while (this.active < this._limit && this.waiters.length > 0) {
      const next = this.waiters.shift()
      if (!next) break
      // 先占住名额再唤醒，避免同一轮循环重复计数
      this.active++
      next()
    }
  }

  async acquire(): Promise<() => void> {
    if (this.active < this._limit) {
      this.active++
      return this.releaseOnce()
    }
    await new Promise<void>((resolve) => this.waiters.push(resolve))
    return this.releaseOnce()
  }

  private releaseOnce(): () => void {
    let released = false
    return () => {
      if (released) return
      released = true
      this.active = Math.max(0, this.active - 1)
      this.wakeWaiters()
    }
  }
}

/**
 * 带优先级的计数信号量：交互任务可以排在后台任务前面。
 *
 * 用于重型解码槽位（HEIC / 视频抽帧）——它的上限是内存/CPU 安全阀，不能共享，
 * 但等待顺序应当让用户当前浏览触发的交互请求优先于后台预热；同级保持 FIFO。
 * 与 Semaphore 一样只排队不拒绝，release 幂等。
 */
export type SemaphorePriority = 'interactive' | 'background'

const PRIORITY_RANK: Record<SemaphorePriority, number> = {
  interactive: 2,
  background: 1,
}

export class PrioritySemaphore {
  private active = 0
  private seq = 0
  private _limit: number
  private readonly waiters: Array<{
    priority: SemaphorePriority
    seq: number
    resolve: () => void
  }> = []

  constructor(limit: number) {
    const n = Number.isFinite(limit) ? Math.floor(limit) : 1
    this._limit = Math.max(1, n)
  }

  get limit(): number {
    return this._limit
  }

  get running(): number {
    return this.active
  }

  get waiting(): number {
    return this.waiters.length
  }

  /** 动态调整上限（最小 1）：升额按交互优先/同级 FIFO 唤醒排队者，降额不抢占运行中任务 */
  setLimit(next: number): void {
    if (!Number.isFinite(next)) return
    const value = Math.max(1, Math.floor(next))
    if (value === this._limit) return
    this._limit = value
    this.wakeWaiters()
  }

  private wakeWaiters(): void {
    while (this.active < this._limit && this.waiters.length > 0) {
      const next = this.takeNextWaiter()
      if (!next) break
      this.active++
      next()
    }
  }

  async acquire(priority: SemaphorePriority = 'background'): Promise<() => void> {
    if (this.active < this._limit) {
      this.active++
      return this.releaseOnce()
    }
    await new Promise<void>((resolve) => {
      this.waiters.push({ priority, seq: this.seq++, resolve })
    })
    return this.releaseOnce()
  }

  private takeNextWaiter(): (() => void) | undefined {
    if (this.waiters.length === 0) return undefined
    let bestIndex = 0
    for (let i = 1; i < this.waiters.length; i++) {
      const candidate = this.waiters[i]!
      const best = this.waiters[bestIndex]!
      const candidateRank = PRIORITY_RANK[candidate.priority]
      const bestRank = PRIORITY_RANK[best.priority]
      if (candidateRank > bestRank || (candidateRank === bestRank && candidate.seq < best.seq)) {
        bestIndex = i
      }
    }
    const [next] = this.waiters.splice(bestIndex, 1)
    return next?.resolve
  }

  private releaseOnce(): () => void {
    let released = false
    return () => {
      if (released) return
      released = true
      this.active = Math.max(0, this.active - 1)
      this.wakeWaiters()
    }
  }
}

/**
 * 全局后台长任务槽位（同步 / 导入 / 云对齐 / 视频迁移）。
 * 跨库共享：槽位满时按 FIFO 排队等待，不拒绝请求；
 * 同库互斥由各业务模块状态机负责，这里只控制全局同时运行数量不超过硬件预算。
 */
export const taskSlots = new Semaphore(resourceProfile.tasks.maxConcurrent)

export async function withTaskSlot<T>(fn: () => Promise<T>): Promise<T> {
  const release = await taskSlots.acquire()
  try {
    return await fn()
  } finally {
    release()
  }
}

/** 自适应采样：事件循环 P99（主线程响应）、可用内存比例、整机 CPU 忙碌比例（0~1） */
export interface AdaptiveSample {
  eventLoopP99Ms: number | null
  freeMemoryRatio: number | null
  /** 可选：旧调用只传前两项时保持兼容（仅按事件循环 + 内存判断） */
  cpuBusyRatio?: number | null
}

const EVENT_LOOP_HIGH_MS = 80
const EVENT_LOOP_HEALTHY_MS = 30
const FREE_MEMORY_LOW_RATIO = 0.08
const CPU_BUSY_HIGH_RATIO = 0.85
const CPU_BUSY_HEALTHY_RATIO = 0.7
/**
 * 事件循环延迟直方图精度（毫秒）。
 * Windows 计时器粒度约 15.6ms：resolution=20 时空闲 P99 也会落在约 32ms，
 * 高于 EVENT_LOOP_HEALTHY_MS(30ms)，导致自适应只能降载、永远不能恢复；
 * 调到 10ms 后空闲 P99 约 16ms，给健康判定留出余量。
 */
const EVENT_LOOP_MONITOR_RESOLUTION_MS = 10
/** 启动后跳过的首个采样窗口数：丢弃初始化/建库/自检阶段的事件循环尖刺，避免刚启动就误降载 */
const STARTUP_WARMUP_TICKS = 1

function isHealthySample(sample: AdaptiveSample): boolean {
  const loopHealthy = sample.eventLoopP99Ms !== null && sample.eventLoopP99Ms < EVENT_LOOP_HEALTHY_MS
  const cpuHealthy = sample.cpuBusyRatio == null || sample.cpuBusyRatio < CPU_BUSY_HEALTHY_RATIO
  return loopHealthy && cpuHealthy
}

/**
 * 纯函数决策：根据事件循环 P99、可用内存比例与 CPU 忙碌比例决定共享池额度调整方向。
 * 返回比当前值小/大/相同；调用方负责节奏与上下限。只调共享池，不动交互优先/重型解码/长任务。
 */
export function nextBackgroundConcurrency(
  current: number,
  bounds: { min: number; max: number },
  sample: AdaptiveSample,
): number {
  const lagging = sample.eventLoopP99Ms !== null && sample.eventLoopP99Ms > EVENT_LOOP_HIGH_MS
  const memoryLow = sample.freeMemoryRatio !== null && sample.freeMemoryRatio < FREE_MEMORY_LOW_RATIO
  const cpuHigh = sample.cpuBusyRatio != null && sample.cpuBusyRatio > CPU_BUSY_HIGH_RATIO
  if (lagging || memoryLow || cpuHigh) return Math.max(bounds.min, current - 1)
  if (isHealthySample(sample) && current < bounds.max) return current + 1
  return current
}

export interface AdaptiveSnapshot {
  value: number
  min: number
  max: number
  lastSample: AdaptiveSample | null
  lastSampledAt: number
  lastAdjustedAt: number
  healthyStreak: number
}

/**
 * 后台共享池自适应控制器（scan + 后台缩略图共用额度）。
 * 只调整共享池容量，不动交互优先策略、重型解码/长任务上限（默认也没有固定交互保留配额）；
 * 带冷却（默认 3 秒采样 + 连续健康且过 6 秒冷却才加回）防抖动。
 */
export class AdaptiveBackgroundController {
  private current: number
  private histogram: IntervalHistogram | null = null
  private timer: NodeJS.Timeout | null = null
  private healthyStreak = 0
  private lastAdjustedAt = 0
  private lastSample: AdaptiveSample | null = null
  private lastSampledAt = 0
  private lastCpuTimes: CpuTimes | null = null
  private warmupTicksRemaining = 0
  private readonly onAdjust: (value: number) => void
  private readonly bounds: { min: number; max: number }
  private readonly intervalMs: number
  private readonly minAdjustIntervalMs: number

  constructor(opts: {
    initial: number
    min: number
    max: number
    onAdjust: (value: number) => void
    intervalMs?: number
    minAdjustIntervalMs?: number
  }) {
    this.current = opts.initial
    this.bounds = { min: opts.min, max: opts.max }
    this.onAdjust = opts.onAdjust
    this.intervalMs = opts.intervalMs ?? 3000
    this.minAdjustIntervalMs = opts.minAdjustIntervalMs ?? 6000
  }

  get value(): number {
    return this.current
  }

  snapshot(): AdaptiveSnapshot {
    return {
      value: this.current,
      min: this.bounds.min,
      max: this.bounds.max,
      lastSample: this.lastSample ? { ...this.lastSample } : null,
      lastSampledAt: this.lastSampledAt,
      lastAdjustedAt: this.lastAdjustedAt,
      healthyStreak: this.healthyStreak,
    }
  }

  /**
   * 性能预设切换时重设边界与起始额度：
   * - 当前额度直接落到新预设的 initial（夹在 min/max 内），并通知调度器；
   * - 清零连续健康计数并进入冷却，避免刚切完就被下一轮采样立刻加码。
   * 不抢占运行中的任务；运行中数量超过新额度时由调度器自然消化。
   */
  reconfigure(opts: { initial: number; min: number; max: number }, now = Date.now()): number {
    const min = Math.max(1, Math.floor(opts.min))
    const max = Math.max(min, Math.floor(opts.max))
    const initial = clamp(Math.floor(opts.initial), min, max)
    this.bounds.min = min
    this.bounds.max = max
    this.current = initial
    this.healthyStreak = 0
    this.lastAdjustedAt = now
    this.onAdjust(this.current)
    return this.current
  }

  start(): void {
    if (this.timer) return
    if (process.env.NODE_TEST_CONTEXT) return // 单测不启动后台定时器，避免进程无法退出
    try {
      this.histogram = monitorEventLoopDelay({ resolution: EVENT_LOOP_MONITOR_RESOLUTION_MS })
      this.histogram.enable()
    } catch {
      this.histogram = null
    }
    this.lastCpuTimes = readCpuTimes()
    this.warmupTicksRemaining = STARTUP_WARMUP_TICKS
    this.timer = setInterval(() => this.tick(), this.intervalMs)
    this.timer.unref?.()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    this.warmupTicksRemaining = 0
    try {
      this.histogram?.disable()
    } catch {
      // 忽略
    }
    this.histogram = null
  }

  /** 供测试直接驱动一次采样（不依赖定时器） */
  observe(sample: AdaptiveSample, now = Date.now()): number {
    this.lastSample = { ...sample }
    this.lastSampledAt = now
    const next = nextBackgroundConcurrency(this.current, this.bounds, sample)
    if (next === this.current) {
      if (next >= this.bounds.max) this.healthyStreak = 0
      else if (isHealthySample(sample)) this.healthyStreak++
      return this.current
    }
    // 降载允许较快响应；加回必须连续健康且过冷却期
    if (next < this.current) {
      this.current = next
      this.healthyStreak = 0
      this.lastAdjustedAt = now
      this.onAdjust(this.current)
      return this.current
    }
    this.healthyStreak++
    if (this.healthyStreak < 3 || now - this.lastAdjustedAt < this.minAdjustIntervalMs) {
      return this.current
    }
    this.current = next
    this.healthyStreak = 0
    this.lastAdjustedAt = now
    this.onAdjust(this.current)
    return this.current
  }

  private tick(): void {
    if (this.warmupTicksRemaining > 0) {
      this.warmupTicksRemaining--
      try {
        this.histogram?.reset()
      } catch {
        // 忽略
      }
      this.lastCpuTimes = readCpuTimes()
      return
    }
    let p99Ms: number | null = null
    if (this.histogram) {
      try {
        // monitorEventLoopDelay 的百分位单位是纳秒；读取后重置，避免旧尖刺永久影响后续窗口
        p99Ms = eventLoopPercentileToMs(this.histogram.percentile(99))
        this.histogram.reset()
      } catch {
        p99Ms = null
      }
    }
    const currentCpuTimes = readCpuTimes()
    const cpuBusyRatio = cpuBusyRatioBetween(this.lastCpuTimes, currentCpuTimes)
    this.lastCpuTimes = currentCpuTimes
    const freeMemoryRatio = freeMemoryRatioNow()
    this.observe({ eventLoopP99Ms: p99Ms, freeMemoryRatio, cpuBusyRatio })
  }
}

/** 供启动日志使用的一行摘要 */
export function describeResourceProfile(p = resourceProfile): string {
  const interactiveLabel = p.thumb.interactive > 0 ? `交互保留${p.thumb.interactive}` : '交互优先不固定保留'
  return (
    `预设=${activePerformancePreset} ` +
    `资源档位=${p.tier} CPU=${p.cpuCores}核 内存=${p.totalMemoryMb}MB ` +
    `计算预算=${p.thumb.total}(共享池初${p.thumb.backgroundInitial}·${p.thumb.backgroundMin}~${p.thumb.backgroundMax},${interactiveLabel},sharp线程${p.thumb.perJobThreads}) ` +
    `扫描上限=${p.scan.maxConcurrent}路(walk${p.scan.walkConcurrency}/stat${p.scan.statConcurrency}/probe${p.scan.probeConcurrency}) ` +
    `长任务=${p.tasks.maxConcurrent} 前端缩略图=${p.client.thumbConcurrency}` +
    (p.overrides.length > 0 ? ` 覆盖=${p.overrides.join(',')}` : '')
  )
}
