/**
 * 任务总线（阶段 3-1）——**薄适配层**，不拥有状态、不改任何行为。
 *
 * 背景：改造前「谁在跑」这件事在三个地方各算过一遍，口径已经开始分叉：
 *   ① `routes/stats.ts` 的 `currentTask()`：import → sync → clouddiff → migrate → scan，给顶栏用
 *   ② `routes/libraries.ts` 的 `libraryBusyGuard()`：同一组判定，但多带「导入三个阶段」的文案分支
 *   ③ 各 domain 模块内部各自 `isXxxBusy()`
 * 三份并存 → 新增第六种任务时必然漏改一处。这里把①的口径收成一份，②在 3-2 接过来。
 *
 * 设计约束（都是刻意为之）：
 *   - **只 import 各 domain 的 `state.ts`（叶子模块）**。若 import `scanner/index.ts` 这类
 *     重模块，core 就会被动依赖 db / metadata / pipeline，还会埋下 scanner → jobs → scanner 的环。
 *     `scanner/state.ts` 就是为此从 index.ts 拆出来的。
 *   - **不写状态、不启动、不取消**。3-9 的 `cancelAll()` 会调各 domain 的 cancel 函数，
 *     那是另一层职责；这里只回答「现在谁在跑、跑的是哪个库」。
 *   - **优先级顺序固定**：import > sync > clouddiff > migrate > scan，与改造前
 *     `currentTask()` 完全一致。这顺序不是美学问题——同一时刻可能真的有两个状态为真
 *     （导入收尾时自己的那次扫描还在跑），顶栏必须显示用户更关心的那个。
 */
import { importState } from '../import/state.js'
import { syncState } from '../icloudpd/state.js'
import { cloudDiffState } from '../clouddiff/state.js'
import { migrateState } from '../migrate/state.js'
import { scanProgress } from '../scanner/state.js'

/** 五种长任务。同一时刻最多一个「主导」任务（见下方优先级） */
export type JobKind = 'import' | 'sync' | 'clouddiff' | 'migrate' | 'scan'

/** 判定优先级：数组顺序即优先级，不可随意调整（理由见文件头） */
export const JOB_PRIORITY: readonly JobKind[] = ['import', 'sync', 'clouddiff', 'migrate', 'scan']

/** 任务的中文短名（日志、文案、前端兜底都用这一份，避免三种叫法） */
export const JOB_LABEL: Record<JobKind, string> = {
  import: '导入照片',
  sync: '同步',
  clouddiff: '云端对齐检查',
  migrate: '视频迁移',
  scan: '照片库扫描',
}

/**
 * 库名解析器：`null` 表示「当前激活库」。
 *
 * 由调用方注入而不是自己查库：这个模块要被单测直接调用，一旦它去读 meta.db，
 * 测试就会读到你本机的库名。生产环境传 `db/libraries.ts` 的 `busyLibraryName`。
 */
export type LibraryNameOf = (id: number | null) => string | null

/**
 * 调用方要提供的两个上下文（都可省，省了就是「不知道哪个库」）。
 *
 * `currentLibraryId` 单独存在的原因：导入与扫描**本身不记库 id**（改造前也是按
 * 「当前库」上报）。若这里自己去找当前库，core 就得 import `db/libraries.ts`，
 * 而那条链会连带 meta 迁移与配置文件，属于反向依赖。
 */
export interface JobContext {
  nameOf?: LibraryNameOf
  currentLibraryId?: () => number | null
}

/** 当前任务快照（`activeJob` 的返回） */
export interface JobInfo {
  kind: JobKind
  /** 任务归属库；null = 无从判断（扫描/对齐检查/迁移只认当前库） */
  libraryId: number | null
  libraryName: string | null
  /** 该任务自己的进度文案（可能为空串，前端按 kind 兜底） */
  message: string
}

/**
 * 各任务「是否占着库」的判定。
 *
 * 逐条与改造前的实现保持一致，包括那两个**容易写错**的过渡态：
 *   - import：`cancelled` 且 `finishedAt == null` 仍算忙（已请求取消、流水线还在收尾，
 *     文件仍在往库里拷、watcher 仍关着）
 *   - sync：`waiting_retry` 也算忙（进程还活着，正在等重试）
 */
const BUSY: Record<JobKind, { busy: () => boolean; libraryId: () => number | null; message: () => string }> = {
  import: {
    busy: () =>
      importState.status === 'running' ||
      (importState.status === 'cancelled' && importState.finishedAt == null),
    // 导入只作用于「当前库」：它没有 libraryId 字段，改造前也按当前库算
    libraryId: () => null,
    message: () => importState.message,
  },
  sync: {
    busy: () => syncState.status === 'running' || syncState.status === 'waiting_retry',
    libraryId: () => (syncState.libraryId > 0 ? syncState.libraryId : null),
    message: () => syncState.message,
  },
  clouddiff: {
    busy: () => cloudDiffState.status === 'running',
    libraryId: () => (cloudDiffState.libraryId > 0 ? cloudDiffState.libraryId : null),
    message: () => cloudDiffState.message,
  },
  migrate: {
    busy: () => migrateState.status === 'running',
    libraryId: () => (migrateState.libraryId > 0 ? migrateState.libraryId : null),
    message: () => migrateState.message,
  },
  scan: {
    busy: () => scanProgress.status === 'scanning',
    libraryId: () => null,
    message: () => scanProgress.message,
  },
}

/** 单个任务是否在执行 */
export function isJobBusy(kind: JobKind): boolean {
  return BUSY[kind].busy()
}

/** 五种任务的忙碌矩阵（与 `JOB_PRIORITY` 同序，便于日志与测试逐项断言） */
export function busyKinds(): Record<JobKind, boolean> {
  const out = {} as Record<JobKind, boolean>
  for (const kind of JOB_PRIORITY) out[kind] = BUSY[kind].busy()
  return out
}

/** 是否有任一长任务在跑（不看是谁） */
export function isAnyJobBusy(): boolean {
  return JOB_PRIORITY.some((kind) => BUSY[kind].busy())
}

/**
 * 当前主导任务；空闲返回 null。
 *
 * 优先级见 `JOB_PRIORITY`。导入与扫描的 `libraryId` 取自 `ctx.currentLibraryId()`
 * （它们不记库 id），其余三种任务用自己状态里的 `libraryId`。
 */
export function activeJob(ctx: JobContext = {}): JobInfo | null {
  for (const kind of JOB_PRIORITY) {
    if (!BUSY[kind].busy()) continue
    const own = BUSY[kind].libraryId()
    const libraryId = own !== null ? own : (ctx.currentLibraryId?.() ?? null)
    return {
      kind,
      libraryId,
      libraryName: ctx.nameOf?.(libraryId) ?? null,
      message: BUSY[kind].message(),
    }
  }
  return null
}
