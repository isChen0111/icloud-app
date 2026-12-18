/**
 * 本机资源画像与自适应并发预算
 *
 * 设计原则（2026-12-17 架构改造）：
 *   硬件限制只决定「跑多快、同时跑几个」，不决定「谁能不能做」。
 *   所有并发槽位与线程数都从这里统一推导，业务模块不再各自写死常量；
 *   运行中只动态调整后台并发（缩略图预热、扫描），交互保留槽位不参与降载。
 *
 * 参数选择参考：
 *   - Node 官方建议用 os.availableParallelism() 而不是 os.cpus().length 估算并行度；
 *   - sharp 的并发任务受 libuv 线程池影响（默认 4，需在 Node 启动前设置 UV_THREADPOOL_SIZE），
 *     sharp.concurrency() 控制的是单张图片内部线程数，两者相乘才是媒体 CPU 线程预算；
 *   - 事件循环延迟用 perf_hooks.monitorEventLoopDelay() 观测；Windows 上不依赖 os.loadavg()。
 *
 * 所有预算都支持环境变量覆盖：
 *   RESOURCE_PROFILE=auto|low|medium|high
 *   THUMB_CONCURRENCY（总缩略图槽位）
 *   SCAN_CONCURRENCY / SCAN_WALK_CONCURRENCY / SCAN_STAT_CONCURRENCY / SCAN_PROBE_CONCURRENCY
 *   TASK_CONCURRENCY / HEAVY_CONCURRENCY
 */
import os from 'node:os'
import { monitorEventLoopDelay, type IntervalHistogram } from 'node:perf_hooks'

export type ResourceTier = 'low' | 'medium' | 'high'

export interface ResourceProfile {
  tier: ResourceTier
  /** 逻辑 CPU 核数（os.availableParallelism） */
  cpuCores: number
  /** 物理内存总量（MB） */
  totalMemoryMb: number
  /** 给系统/UI 预留后用于媒体与后台任务的核数 */
  usableCores: number
  thumb: {
    /** 缩略图总槽位（后台 + 交互共享的硬上限） */
    total: number
    /** 交互保留槽位（后台最多只能占 total - interactive） */
    interactive: number
    /** 后台槽位初始值 / 下限 / 上限（运行中按反馈在 min~max 调整） */
    backgroundInitial: number
    backgroundMin: number
    backgroundMax: number
    /** 单张图片 sharp/libvips 线程数 */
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

  // 缩略图总槽位：沿用经实测验证的「约半核数」口径，高配上限放宽到 8；
  // 每张图内部 sharp 线程默认 2（低核/小机器 1），两者相乘控制在可用核数附近。
  const defaultThumbTotal =
    tier === 'high' ? clamp(8, 2, 8) : clamp(Math.floor(usableCores / 2), 2, tier === 'medium' ? 6 : 4)
  const thumbTotalOverride = read('THUMB_CONCURRENCY')
  const thumbTotal = thumbTotalOverride ?? defaultThumbTotal
  if (thumbTotalOverride !== undefined) overrides.push(`THUMB_CONCURRENCY=${thumbTotalOverride}`)

  // 交互保留槽位的前提是总槽位至少 2 个：total=1 时不可能既留 1 个给交互又让后台有槽可跑。
  // 之前 total=1 时仍算出 interactive=1、backgroundInitial=1，但调度器只能保证后台最多
  // 占 total 个槽位，导致后台占满唯一槽位、交互任务仍要等它跑完，保留槽位成了假承诺。
  // 显式覆盖到 1 时如实声明「没有可单独保留的交互槽」：交互仍靠优先级优先出队，但不预留空槽。
  const interactive = thumbTotal <= 1 ? 0 : clamp(Math.ceil(thumbTotal / 4), 1, 2)
  const backgroundInitial = Math.max(1, thumbTotal - interactive)
  const perJobThreads = clamp(Math.floor(Math.max(1, usableCores) / Math.max(1, thumbTotal)), 1, 2)

  const defaultHeavy = totalMemoryMb >= 16384 && cpuCores >= 8 ? 2 : 1
  const heavyOverride = read('HEAVY_CONCURRENCY')
  const heavyConcurrency = heavyOverride ?? defaultHeavy
  if (heavyOverride !== undefined) overrides.push(`HEAVY_CONCURRENCY=${heavyOverride}`)

  const ffmpegThreadsInteractive = clamp(Math.floor(cpuCores / 2), 1, 4)
  const ffmpegThreadsBackground = clamp(Math.floor(cpuCores / 4), 1, 2)

  const defaultScanConcurrent = tier === 'low' ? 1 : 2
  const scanConcurrentOverride = read('SCAN_CONCURRENCY')
  const scanMaxConcurrent = scanConcurrentOverride ?? defaultScanConcurrent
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

  const defaultTaskConcurrent = tier === 'low' ? 1 : 2
  const taskOverride = read('TASK_CONCURRENCY')
  const taskMaxConcurrent = taskOverride ?? defaultTaskConcurrent
  if (taskOverride !== undefined) overrides.push(`TASK_CONCURRENCY=${taskOverride}`)

  // 前端并发预算 = 后端缩略图总槽位（上限 4，浏览器 HTTP/1.1 同源连接约 6：
  // 给 /api/stats 轮询、视频流等其他请求留 2 个连接余量）。
  // 不再下发 interactive 保留槽位（1~2）：那是后台与交互之间的后端优先级概念，
  // 拿它限制前端会让低/中配每次只能同时加载 1~2 张缩略图，照片墙出图明显偏慢；
  // 交互请求在后端始终最高优先，缓存命中已直出、不占队列，并发打满总槽位也不会
  // 让后台越界（后台只能使用剩余槽位并由 AdaptiveBackgroundController 降载）。
  const clientThumbConcurrency = clamp(Math.min(thumbTotal, 4), 1, 4)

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
      backgroundMin: 1,
      backgroundMax: backgroundInitial,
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

/** 给 /api/stats 与日志的公开快照（不含内部实现细节） */
export function publicResourceSnapshot(): Record<string, unknown> {
  return {
    tier: resourceProfile.tier,
    cpuCores: resourceProfile.cpuCores,
    totalMemoryMb: resourceProfile.totalMemoryMb,
    thumb: { ...resourceProfile.thumb },
    heavy: { ...resourceProfile.heavy },
    scan: { ...resourceProfile.scan },
    tasks: { ...resourceProfile.tasks },
    client: { ...resourceProfile.client },
    overrides: [...resourceProfile.overrides],
  }
}

/**
 * 简单计数信号量：给「跨库长任务/重型解码」做全局限流。
 * 等待者按 FIFO 排队；只影响等待时间，不拒绝任务。
 */
export class Semaphore {
  private active = 0
  private readonly waiters: Array<() => void> = []

  constructor(readonly limit: number) {}

  get running(): number {
    return this.active
  }

  get waiting(): number {
    return this.waiters.length
  }

  async acquire(): Promise<() => void> {
    if (this.active < this.limit) {
      this.active++
      return this.releaseOnce()
    }
    await new Promise<void>((resolve) => this.waiters.push(resolve))
    this.active++
    return this.releaseOnce()
  }

  private releaseOnce(): () => void {
    let released = false
    return () => {
      if (released) return
      released = true
      this.active--
      const next = this.waiters.shift()
      if (next) next()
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

/**
 * 纯函数决策：根据事件循环 P99 与可用内存比例决定后台并发调整方向。
 * 返回比当前值小/大/相同；调用方负责节奏与上下限。
 */
export function nextBackgroundConcurrency(
  current: number,
  bounds: { min: number; max: number },
  sample: { eventLoopP99Ms: number | null; freeMemoryRatio: number | null },
): number {
  const lagging = sample.eventLoopP99Ms !== null && sample.eventLoopP99Ms > 80
  const memoryLow = sample.freeMemoryRatio !== null && sample.freeMemoryRatio < 0.08
  if (lagging || memoryLow) return Math.max(bounds.min, current - 1)
  const healthy = sample.eventLoopP99Ms !== null && sample.eventLoopP99Ms < 30
  if (healthy && current < bounds.max) return current + 1
  return current
}

export interface AdaptiveSample {
  eventLoopP99Ms: number | null
  freeMemoryRatio: number | null
}

/**
 * 后台缩略图并发自适应控制器。
 * 只调整后台槽位，不降交互保留槽位；带冷却（默认 3 秒采样 + 连续健康才加回）防抖动。
 */
export class AdaptiveBackgroundController {
  private current: number
  private histogram: IntervalHistogram | null = null
  private timer: NodeJS.Timeout | null = null
  private healthyStreak = 0
  private lastAdjustedAt = 0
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

  start(): void {
    if (this.timer) return
    if (process.env.NODE_TEST_CONTEXT) return // 单测不启动后台定时器，避免进程无法退出
    try {
      this.histogram = monitorEventLoopDelay({ resolution: 20 })
      this.histogram.enable()
    } catch {
      this.histogram = null
    }
    this.timer = setInterval(() => this.tick(), this.intervalMs)
    this.timer.unref?.()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    try {
      this.histogram?.disable()
    } catch {
      // 忽略
    }
    this.histogram = null
  }

  /** 供测试直接驱动一次采样（不依赖定时器） */
  observe(sample: AdaptiveSample, now = Date.now()): number {
    const next = nextBackgroundConcurrency(this.current, this.bounds, sample)
    if (next === this.current) {
      if (next >= this.bounds.max) this.healthyStreak = 0
      else if (sample.eventLoopP99Ms !== null && sample.eventLoopP99Ms < 30) this.healthyStreak++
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
    let p99Ms: number | null = null
    if (this.histogram) {
      // monitorEventLoopDelay 的百分位单位是纳秒
      const p99 = this.histogram.percentile(99)
      if (Number.isFinite(p99) && p99 > 0) p99Ms = p99 / 1e6
    }
    let freeMemoryRatio: number | null = null
    try {
      const total = os.totalmem()
      if (total > 0) freeMemoryRatio = os.freemem() / total
    } catch {
      freeMemoryRatio = null
    }
    this.observe({ eventLoopP99Ms: p99Ms, freeMemoryRatio })
  }
}

/** 供启动日志使用的一行摘要 */
export function describeResourceProfile(p = resourceProfile): string {
  return (
    `资源档位=${p.tier} CPU=${p.cpuCores}核 内存=${p.totalMemoryMb}MB ` +
    `缩略图=${p.thumb.total}(交互${p.thumb.interactive}/后台${p.thumb.backgroundInitial},sharp线程${p.thumb.perJobThreads}) ` +
    `扫描=${p.scan.maxConcurrent}路(walk${p.scan.walkConcurrency}/stat${p.scan.statConcurrency}/probe${p.scan.probeConcurrency}) ` +
    `长任务=${p.tasks.maxConcurrent} 前端缩略图=${p.client.thumbConcurrency}` +
    (p.overrides.length > 0 ? ` 覆盖=${p.overrides.join(',')}` : '')
  )
}
