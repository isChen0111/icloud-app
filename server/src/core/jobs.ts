/**
 * 任务总线（阶段 3-1）——**薄适配层**，不拥有状态、不改任何行为。
 *
 * 背景：改造前「谁在跑」这件事在三个地方各算过一遍，口径已经开始分叉：
 *   ① `routes/stats.ts` 的 `currentTask()`：import → sync → clouddiff → migrate → scan，给顶栏用
 *   ② `routes/libraries.ts` 的 `libraryBusyGuard()`：同一组判定，但多带「导入三个阶段」的文案分支
 *   ③ 各 domain 模块内部各自 `isXxxBusy()`
 * 三份并存 → 新增第六种任务时必然漏改一处。这里把①的口径收成一份，②在 3-2 接过来。
 * 第二批 2B 与第三批 3A/3C 起，import / sync / clouddiff / migrate / auth 路由各自的启动互斥检查
 * 也收口到这里（`assertCanStart()`、`assertIdle()` 与 `authStartConflict()`），路由不再手写状态判断。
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
import { importState, importStateOf, isImportBusyFor } from '../import/state.js'
import { syncState, syncStateOf } from '../icloudpd/state.js'
import { cloudDiffState, cloudDiffStateOf } from '../clouddiff/state.js'
import { migrateState, migrateStateOf } from '../migrate/state.js'
import { scanProgress, scanProgressOf, pendingScanCountOf } from '../scanner/state.js'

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
      // pending 计数覆盖「上一轮刚结束、下一轮还排在扫描链里没来得及把 status 改成
      // scanning」的瞬间；只看 status 会让删库/转移在排队扫描开始前误放行。
      busy: () => scanProgress.status === 'scanning' || pendingScanCountOf() > 0,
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
 * 扫描 / 导入状态 token（计数缓存等只读快照用）。
 *
 * 传 `libraryId` 时直接读该库自己的状态，不依赖请求作用域——库列表与管理台会一次
 * 展示多个库，不能在无作用域或别的库作用域里读代理状态；不传时读当前作用域代理
 * （无作用域会抛 LIBRARY_SCOPE_MISSING）。与 `countCacheToken` 约定的格式保持
 * `${scan.status}:${imp.status}` 不变。
 */
export function jobStateToken(libraryId?: number | null): string {
  const scan = libraryId != null ? scanProgressOf(libraryId) : scanProgress
  const imp = libraryId != null ? importStateOf(libraryId) : importState
  return `${scan.status}:${imp.status}`
}

/** 单库任务状态摘要（照片库卡片用）：只描述「是否忙 / 是否是等待重试」 */
export interface LibraryTaskSummary {
  kind: JobKind
  status: 'running' | 'waiting_retry'
}

/**
 * 指定库当前的主导任务（无任务返回 null）。
 *
 * 按 JOB_PRIORITY 取最高优先级，只读该库自己的内存状态，供 `/api/stats` 的
 * `libraryTasks` 字段给照片库卡片展示。必须显式传 libraryId，不读当前作用域——
 * 设置页要一次展示多个库，非当前库的任务也必须看得到。
 */
export function activeLibraryTaskOf(libraryId: number): LibraryTaskSummary | null {
  if (isImportBusyFor(libraryId)) return { kind: 'import', status: 'running' }
  const sync = syncStateOf(libraryId)
  if (sync.status === 'running' || sync.status === 'waiting_retry') {
    return { kind: 'sync', status: sync.status === 'waiting_retry' ? 'waiting_retry' : 'running' }
  }
  if (cloudDiffStateOf(libraryId).status === 'running') return { kind: 'clouddiff', status: 'running' }
  if (migrateStateOf(libraryId).status === 'running') return { kind: 'migrate', status: 'running' }
  if (scanProgressOf(libraryId).status === 'scanning' || pendingScanCountOf(libraryId) > 0) {
    return { kind: 'scan', status: 'running' }
  }
  return null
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

/**
 * 守卫要拦的动作：删库 / 删照片。
 *
 * 2026-12-17 多库改造后「切库」已不是后端动作（纯前端视图切换），
 * 因此删除 `'switch'` 分支；忙碌判定只看当前请求所绑定库的作用域状态。
 */
export type GuardedAction = 'delete' | 'delete-asset' | 'transfer'

export interface IdleGuardOptions {
  nameOf?: LibraryNameOf
  /**
   * 当前库是否有活跃的 iCloud 登录会话。
   * 由调用方按当前库读取后传入，避免 core 直接依赖 icloudpd/auth.ts 与 context。
   */
  authBusy?: boolean
}

/** 启动守卫的动作：import / clouddiff / migrate 路由与 sync 启动的统一入口 */
export type StartAction = 'import' | 'sync' | 'clouddiff' | 'migrate-precheck'

export interface StartGuardOptions {
  /** 同 IdleGuardOptions.authBusy：只有共用该库 cookie 的启动动作需要传 */
  authBusy?: boolean
}

/** 认证启动冲突：文案与错误码一起返回，路由原样 409 回去 */
export interface AuthStartConflict {
  error: string
  code: 'CLOUD_DIFF_BUSY' | 'SYNC_BUSY'
}

/** 动作在文案里的说法（「再 + 做什么」） */
function actionTail(action: GuardedAction): string {
  if (action === 'delete-asset') return '再删除照片'
  if (action === 'transfer') return '再转移照片库'
  return '再删除照片库'
}

/** 各类任务拒绝文案的后半句（删照片 / 删库 / 转移库的措辞不同） */
function denyTail(kind: 'sync' | 'clouddiff' | 'migrate', action: GuardedAction): string {
  if (action === 'delete-asset') return kind === 'migrate' ? '再删除照片' : '再删除照片'
  if (action === 'transfer') return '再转移照片库'
  return kind === 'migrate' ? '再删除照片库' : '再删除照片库'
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
export function assertIdle(action: GuardedAction, opts: IdleGuardOptions = {}): string | null {
  const nameOf = opts.nameOf ?? (() => null)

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
    return `${prefix}同步任务执行中，请先等待完成或取消后${denyTail('sync', action)}`
  }
  // 云端对齐检查会跑 icloudpd（共用该库 cookie 目录）并增删本地文件，删库/删照片都必须等它结束
  if (isJobBusy('clouddiff')) {
    const prefix = tag(nameOf(cloudDiffState.libraryId > 0 ? cloudDiffState.libraryId : null))
    return `${prefix}云端对齐检查执行中，请先等待完成或取消后${denyTail('clouddiff', action)}`
  }
  // 迁移会 spawn icloudpd 删云端并 rename 本地文件，删库/删照片必须等它结束
  if (isJobBusy('migrate')) {
    const prefix = tag(nameOf(migrateState.libraryId > 0 ? migrateState.libraryId : null))
    return `${prefix}视频迁移执行中，请先等待完成或停止后${denyTail('migrate', action)}`
  }
  // 在途扫描未完成时拒绝删库/删照片：删库会释放库目录与连接，删照片会和扫描对账竞争
  if (isJobBusy('scan')) {
    const libName = nameOf(scanProgress.libraryId > 0 ? scanProgress.libraryId : null)
    const prefix = libName ? `照片库「${libName}」` : '照片库'
    if (action === 'delete-asset') return `${prefix}扫描进行中，请稍候再删除照片`
    if (action === 'transfer') return `${prefix}扫描进行中，请稍候再转移`
    return `${prefix}扫描进行中，请稍候再删除`
  }
  // 迁移执行/补搬历史上在 assertIdle 之后再单独查一次登录态；这里收成可选分支，顺序不变
  if (opts.authBusy) return '正在登录 iCloud，请先完成或取消登录'
  return null
}

/** 启动守卫里的「扫描进行中」口径：保持旧路由只看 status，不把 pending 队列算进来 */
function isScanRunning(): boolean {
  return scanProgress.status === 'scanning'
}

/**
 * 认证启动互斥（POST /api/auth 专用）。
 *
 * 认证请求的目标库来自 body.libraryId，不在目标库的请求作用域内，因此必须按显式
 * libraryId 读状态；判定顺序、文案与错误码逐字保持：云端对齐运行中先于同步
 * （running/waiting_retry 都算占着 cookie）。返回 null = 可以启动认证。
 */
export function authStartConflict(libraryId: number): AuthStartConflict | null {
  if (cloudDiffStateOf(libraryId).status === 'running') {
    return { error: '云端对齐检查执行中，请等待完成或取消后再登录', code: 'CLOUD_DIFF_BUSY' }
  }
  const sync = syncStateOf(libraryId)
  if (sync.status === 'running' || sync.status === 'waiting_retry') {
    return { error: '同步任务执行中，请等待完成或取消后再登录', code: 'SYNC_BUSY' }
  }
  return null
}

/**
 * 启动互斥守卫（第二批 2B 从 import / clouddiff / migrate 路由收口而来，第三批 3A 补 sync）。
 *
 * 路由只负责把当前库的登录态（authBusy）算好传进来，不再各自按不同顺序拼状态判断。
 * 返回 null = 可以启动；返回字符串 = 409 的人话原因，调用方原样返回。
 *
 * 注意：各启动入口的历史提示顺序不同（例如导入先报同步再报扫描，对齐先报自己再报
 * 同步），且启动守卫对扫描只认 `scanProgress.status === 'scanning'`（与旧路由一致，
 * 不像 assertIdle 那样把排队扫描也算忙），所以按入口分别保留，不要合并成全局
 * JOB_PRIORITY。领域层的操作租约（core/libraryOperationLease.ts）仍是最终竞态守卫。
 */
export function assertCanStart(action: StartAction, opts: StartGuardOptions = {}): string | null {
  if (action === 'import') {
    if (isJobBusy('sync')) return '同步任务执行中，请先等待完成或取消后再导入'
    if (isScanRunning()) return '照片库扫描进行中，请稍候再导入'
    if (isJobBusy('import')) return '已有导入任务执行中，请等待完成或取消'
    return null
  }

  if (action === 'sync') {
    if (isJobBusy('import')) return '照片导入进行中，请等待完成或取消后再同步'
    if (isJobBusy('sync')) return '已有同步任务在执行中，请等待或取消'
    if (isJobBusy('clouddiff')) return '云端对齐检查执行中，请等待完成或取消后再同步'
    if (opts.authBusy) return '正在登录 iCloud，请先完成或取消登录后再同步'
    return null
  }

  if (action === 'clouddiff') {
    if (isJobBusy('clouddiff')) return '已有对比任务在执行，请等待完成或取消'
    if (isJobBusy('sync')) return '同步任务执行中，请先等待完成或取消'
    if (opts.authBusy) return '正在登录 iCloud，请先完成或取消登录'
    if (isJobBusy('import')) return '照片导入进行中，请等待完成或取消'
    if (isJobBusy('migrate')) return '视频迁移执行中，请先等待完成或停止'
    if (isScanRunning()) return '照片库扫描进行中，请稍候'
    return null
  }

  // migrate-precheck：迁移自己的占用最先报，避免已有迁移任务时被同步/登录提示盖住
  if (isJobBusy('migrate')) return '已有迁移任务在执行，请等待完成或停止'
  if (isJobBusy('sync')) return '同步任务执行中，请先等待完成或取消'
  if (opts.authBusy) return '正在登录 iCloud，请先完成或取消登录'
  if (isJobBusy('clouddiff')) return '云端对齐检查执行中，请先等待完成或取消'
  if (isJobBusy('import')) return '照片导入进行中，请等待完成或取消'
  if (isScanRunning()) return '照片库扫描进行中，请稍候'
  return null
}
