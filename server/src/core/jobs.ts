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
 * 调用方可提供的两个上下文（都可省，省了就是「不知道哪个库」）。
 *
 * 任务状态优先提供自身的库 id；`currentLibraryId` 仅作为兼容未记录归属时的回退。
 * 若这里自己查当前库，core 就得 import `db/libraries.ts`，而那条链会连带 meta
 * 迁移与配置文件，属于反向依赖。
 */
export interface JobContext {
  nameOf?: LibraryNameOf
  currentLibraryId?: () => number | null
}

/** 当前任务快照（`activeJob` 的返回） */
export interface JobInfo {
  kind: JobKind
  /** 任务归属库；null = 无法判定 */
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
const BUSY: Record<JobKind, { busy: () => boolean; libraryId: () => number | null; message: () => string }> =
  {
    import: {
      busy: () =>
        importState.status === 'running' ||
        (importState.status === 'cancelled' && importState.finishedAt == null),
      libraryId: () => (importState.libraryId > 0 ? importState.libraryId : null),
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
      libraryId: () => (scanProgress.libraryId > 0 ? scanProgress.libraryId : null),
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
 * 优先级见 `JOB_PRIORITY`。任务优先使用自身状态里记录的 `libraryId`；
 * 只有状态尚未记录归属时，才使用调用方提供的当前库 id。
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

/** 守卫要拦的动作：切库 / 删库 / 删照片 */
export type GuardedAction = 'switch' | 'delete' | 'delete-asset'

/** 动作在文案里的说法（「再 + 做什么」） */
function actionTail(action: GuardedAction): string {
  if (action === 'switch') return '再切换照片库'
  if (action === 'delete-asset') return '再删除照片'
  return '再删除照片库'
}

/** 文案前缀：有库名就带上，没有就退回旧文案（测试与无库场景） */
function tag(name: string | null): string {
  return name ? `照片库「${name}」` : ''
}

/**
 * 忙碌守卫（阶段 3-2 从 `routes/libraries.ts` 迁来，**文案逐字未改**）。
 *
 * 返回 null = 放行；返回字符串 = 该拒绝的原因（调用方原样 409 回去）。
 *
 * 为什么放在 core/jobs：它和 `activeJob()` 是同一组判定。改造前两处各写一遍——
 * 顶栏按「导入→同步→对齐→迁移→扫描」，守卫里却是「导入→同步→对齐→迁移→扫描」
 * 另外加了三段导入文案分支，任何一边加了新任务，另一边就会说错话。
 *
 * 判定顺序不动：即便同一时刻真有两条状态为真（导入收尾时它自己那次扫描还在跑），
 * 也必须报用户更该等的那一条。
 */
export function assertIdle(action: GuardedAction, opts?: { nameOf?: LibraryNameOf }): string | null {
  const nameOf = opts?.nameOf ?? (() => null)

  // 导入任务在跑时拒绝切库/删库/删照片（导入会向 import/ 目录写文件并依赖 runScan 落库）
  if (isJobBusy('import')) {
    // 三个阶段文案不同（C-06）：归置中可取消、取消后正在收尾、落库中不可取消。
    // 一律说「请等待完成或取消」会在后两种情况下误导用户去点一个已经无效的取消。
    const what =
      importState.phase === 'scanning'
        ? '导入的照片正在入库，请稍候'
        : importState.cancelRequested
          ? '导入正在收尾，请稍候'
          : '正在导入照片，请等待完成或取消'
    return `${tag(nameOf(importState.libraryId > 0 ? importState.libraryId : null))}${what}${actionTail(action)}`
  }
  if (isJobBusy('sync')) {
    const prefix = tag(nameOf(syncState.libraryId > 0 ? syncState.libraryId : null))
    if (action === 'switch') return `${prefix}同步任务执行中，请先等待完成或取消后再切换照片库`
    // 删库/删照片共用旧文案里「再删除照片（库）」的区分
    return action === 'delete-asset'
      ? `${prefix}同步任务执行中，请先等待完成或取消后再删除照片`
      : `${prefix}同步任务执行中，请先等待完成或取消后再删除照片库`
  }
  // 云端对齐检查会跑 icloudpd（共用 cookie 目录）并增删本地文件，切库/删库/删照片都必须等它结束
  if (isJobBusy('clouddiff')) {
    const prefix = tag(nameOf(cloudDiffState.libraryId > 0 ? cloudDiffState.libraryId : null))
    if (action === 'switch') return `${prefix}云端对齐检查执行中，请先等待完成或取消后再切换照片库`
    return action === 'delete-asset'
      ? `${prefix}云端对齐检查执行中，请先等待完成或取消后再删除照片`
      : `${prefix}云端对齐检查执行中，请先等待完成或取消后再删除照片库`
  }
  // 迁移会 spawn icloudpd 删云端并 rename 本地文件：切库会让 spawn 用错 cookie 目录、
  // rename 跨库移动，比对齐检查更危险，必须等它结束。
  if (isJobBusy('migrate')) {
    const prefix = tag(nameOf(migrateState.libraryId > 0 ? migrateState.libraryId : null))
    if (action === 'switch') return `${prefix}视频迁移执行中，请先等待完成或停止后再切换照片库`
    return action === 'delete-asset'
      ? `${prefix}视频迁移执行中，请先等待完成或停止后再删除照片`
      : `${prefix}视频迁移执行中，请先等待完成或停止后再删除照片库`
  }
  // 在途扫描未完成时拒绝切换/删除（审查 P1）：旧扫描会在切库后继续经 getDb() 代理写入新库，
  // 其删除对账会把新库资产判为孤儿批量删除 → 数据记录被清空/污染
  if (isJobBusy('scan')) {
    const libName = nameOf(scanProgress.libraryId > 0 ? scanProgress.libraryId : null)
    // 旧文案本身已带「照片库」：有库名时不能再套 tag()，否则出现「照片库「X」照片库扫描」
    const prefix = libName ? `照片库「${libName}」` : '照片库'
    if (action === 'switch') return `${prefix}扫描进行中，请稍候再切换`
    if (action === 'delete-asset') return `${prefix}扫描进行中，请稍候再删除照片`
    return `${prefix}扫描进行中，请稍候再删除`
  }
  return null
}
