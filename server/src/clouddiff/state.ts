/**
 * 云端对齐检查：内存任务状态
 *
 * 为什么单独一个文件：`routes/libraries.ts`（切库守卫）与 `routes/auth.ts`、
 * `routes/sync.ts` 都要判断「有没有对比任务在跑」。如果把这个状态放进编排模块
 * （index.ts，会 import scanner / icloudpd / fs），那些守卫就会被拖进一条很重的
 * 依赖链，还容易形成环。这里只保留纯数据 + 两个纯函数。
 *
 * 与 syncState 一样是模块级单例：前端按库展示，但物理上同一时刻只有激活库能跑任务，
 * 所以单例不会串库；`libraryId` 字段用于前端判断「这个状态是不是本库的」。
 */

export type CloudDiffStatus = 'idle' | 'running' | 'done' | 'error' | 'cancelled'

/** 任务阶段：扫描本地 → 拉云端清单 → 对比 → 落盘 */
export type CloudDiffPhase = 'idle' | 'scanning' | 'listing' | 'comparing' | 'saving'

export interface CloudDiffState {
  status: CloudDiffStatus
  phase: CloudDiffPhase
  /** 任务所属库（0 = 无） */
  libraryId: number
  /** 本次对比 id（兼作探针目录名与报告文件名） */
  runId: string | null
  message: string
  /** 已解析的云端条目数（listing 阶段递增） */
  cloudFiles: number
  /** 本地 icloud 文件数（comparing 阶段回填） */
  localFiles: number
  startedAt: string | null
  finishedAt: string | null
  pid: number | null
}

export const cloudDiffState: CloudDiffState = {
  status: 'idle',
  phase: 'idle',
  libraryId: 0,
  runId: null,
  message: '',
  cloudFiles: 0,
  localFiles: 0,
  startedAt: null,
  finishedAt: null,
  pid: null,
}

/** 是否有任务在执行（running 才算；done/error 可以随时重跑） */
export function isCloudDiffBusy(): boolean {
  return cloudDiffState.status === 'running'
}

/**
 * 任务是否已被取消。
 *
 * 写成函数而不是直接比较字段：编排函数里有多处「await 前查一次、await 后查一次」，
 * 直接比较会被 TS 的控制流分析判成「类型没有交集」（它不知道 await 期间字段会被改）。
 */
export function isCloudDiffCancelled(): boolean {
  return cloudDiffState.status === 'cancelled'
}

/** 复位（新任务开始 / 取消后） */
export function resetCloudDiffState(): void {
  cloudDiffState.status = 'idle'
  cloudDiffState.phase = 'idle'
  cloudDiffState.libraryId = 0
  cloudDiffState.runId = null
  cloudDiffState.message = ''
  cloudDiffState.cloudFiles = 0
  cloudDiffState.localFiles = 0
  cloudDiffState.startedAt = null
  cloudDiffState.finishedAt = null
  cloudDiffState.pid = null
}
