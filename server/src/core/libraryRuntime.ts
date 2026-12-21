/**
 * 照片库运行时上下文（2026-12-17 多库架构重构；2026-12-18 移除测试默认回退）
 *
 * 旧单库实现维护一个全局 `current` 作为「当前激活库」，所有请求/任务都读它；
 * 多用户同时用不同库时，切库会改全局状态，导致任务被冲掉、路径串库。
 *
 * 新模型：
 *   - **没有全局激活库**。每个 HTTP 请求 / 后台任务在进入时用显式库 id 校验归属后，
 *     通过 `runWithLibrary(paths, fn)`（AsyncLocalStorage.run）绑定本次执行的库；
 *   - 模块内读路径一律 `libraryPaths()`，只读 ALS 作用域；没有作用域直接抛
 *     `LIBRARY_SCOPE_MISSING`，不存在任何默认路径、测试环境变量分支或 fallback；
 *   - 测试通过 `src/test-utils/libraryScope.ts`（仅测试编译，不进生产构建）建立测试作用域，
 *     生产 `libraryRuntime.ts` 不感知测试。
 *
 * 为什么用 run 而不是 enterWith：
 *   Node 官方文档明确建议优先使用 `run()`（作用域在有界回调内自动失效）；
 *   `enterWith()` 会把 store 挂到当前异步资源上且无法显式收回，长期迭代容易泄漏。
 *   请求侧在 Fastify onRequest 里用回调形式的 `run(..., done)` 绑定，下游 handler 继承。
 */
import path from 'node:path'
import { AsyncLocalStorage } from 'node:async_hooks'

/** 某一次执行绑定的库路径集合 */
export interface LibraryPaths {
  libraryId: number | null
  /** 照片库根目录（`.../PhotoLib/lib1`） */
  root: string
  /** 该库的缓存目录（缩略图、library.db、delete-tmp 都在这里） */
  cacheDir: string
  /** 该库的 SQLite 文件 */
  dbPath: string
  /** icloudpd 会话目录（cookie 按库隔离，一个 Apple ID 只能绑一个库） */
  cookieDir: string
}

/** 库作用域（请求与后台任务共用同一个 ALS 实例，子任务自动继承父任务的库） */
const scope = new AsyncLocalStorage<LibraryPaths>()

/** 非测试运行时漏绑库作用域的明确错误（不让它静默写默认路径） */
export class LibraryScopeMissingError extends Error {
  readonly code = 'LIBRARY_SCOPE_MISSING'

  constructor() {
    super(
      '当前执行没有绑定照片库上下文：请求/后台任务必须通过 runWithLibrary 绑定，CLI 请显式传入 libraryPathsOf(lib)',
    )
    this.name = 'LibraryScopeMissingError'
  }
}

/** 当前执行所属库的路径（唯一事实来源） */
export function libraryPaths(): LibraryPaths {
  const scoped = scope.getStore()
  if (scoped) return scoped
  throw new LibraryScopeMissingError()
}

/** 从注册表行构造路径集合（纯函数） */
export function libraryPathsOf(lib: {
  id: number
  library_root: string
  cache_dir: string
  cookie_dir: string
}): LibraryPaths {
  return {
    libraryId: lib.id,
    root: lib.library_root,
    cacheDir: lib.cache_dir,
    dbPath: path.join(lib.cache_dir, 'library.db'),
    cookieDir: lib.cookie_dir,
  }
}

/**
 * 把一段执行绑定到指定库。
 *
 * - HTTP 请求：在 onRequest 钩子里 `runWithLibrary(paths, () => done())`；
 * - 后台长任务：启动/编排入口显式 `runWithLibrary(libPaths, () => run...)`，所有
 *   await 之后的续体仍继承同一个库，不再受任何「切库」影响（切库已不存在）。
 */
export function runWithLibrary<T>(paths: LibraryPaths, fn: () => T): T {
  return scope.run(paths, fn)
}

/** 当前是否已绑定到某个库（诊断与测试用） */
export function inRequestScope(): boolean {
  return scope.getStore() !== undefined
}
