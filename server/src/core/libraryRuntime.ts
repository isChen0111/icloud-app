/**
 * 照片库运行时（阶段 3-3）
 *
 * 改造前，「当前库的四个路径」直接写在 `config.libraryRoot / cacheDir / dbPath` 上：
 * 启动或切库时由 `context.applyLibraryPaths()` 覆写这三个字段，各模块再去 config 读。
 * 这在单库时代够用，但它有两个硬伤，都是阶段 3.5（多用户隔离）绕不过去的：
 *
 *   ① **路径是散落的全局可变量**。任何模块都能在任意时刻改 `config.libraryRoot`，
 *      没有「此刻到底属于哪个库」的单一事实来源。一次漏改就会让 A 库的扫描写进 B 库。
 *   ② **没有库身份**。路径里没有 libraryId，日志与错误文案只能写「照片库」，
 *      多库以后排查问题要靠猜。
 *
 * 这里把「当前激活库」收成一个对象：库 id + 四个路径。规则只有两条：
 *   - 读路径一律 `libraryPaths()`，它是唯一事实来源；
 *   - 切换一律 `applyLibrary()` / `resetLibrary()`，别处不许直接赋值。
 *
 * `config.libraryRoot / cacheDir / dbPath` 退化成**投影**（getter/setter 转发到这里），
 * 这样阶段 3-5 之前的老代码（以及大量测试里 `config.libraryRoot = tmp` 的写法）不用改，
 * 但改的已经不是 config，而是本模块。3-5 会把投影彻底拆掉。
 *
 * 刻意不含的东西：SQLite 连接。多用户在本项目里是**隔离**而不是并发
 * （同一时刻只服务一个库的读写），单连接 + 切库重开就够；连接的生命周期仍归 `db/index.ts`，
 * 它改为按本模块的 `dbPath` 判断是否需要重开。
 */
import path from 'node:path'
import { AsyncLocalStorage } from 'node:async_hooks'
import { projectRoot } from './projectRoot.js'

/** 当前激活库的路径集合。`libraryId = null` 表示「没有激活库」（首次引导前的占位状态） */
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

/** 无库时的默认路径：保持改造前 `config` 的初值，任何依赖「默认值」的老行为都不变 */
function defaults(): LibraryPaths {
  const cacheDir = path.join(projectRoot, 'server', 'cache')
  return {
    libraryId: null,
    root: path.join(projectRoot, 'PhotoLib'),
    cacheDir,
    dbPath: path.join(cacheDir, 'library.db'),
    cookieDir: '',
  }
}

/** 唯一可变状态。不导出变量本身，只导出读写函数，避免又被绕过去直接赋值 */
let current: LibraryPaths = defaults()

/**
 * 请求级作用域（阶段 3.5-B）。
 *
 * 为什么用 AsyncLocalStorage 而不是把 paths 一层层传进 handler：
 * 阶段 3-4 已经把 `LibraryPaths` 显式传给了 thumbs / scan / watcher / clouddiff / migrate，
 * 但路由内部还有几十处 `libraryPaths()` 与 `getDb()`（13 个文件、约 30 处）。
 * 多用户要求「这条请求看哪个库」必须逐请求决定 —— 若改成显式传参，这些地方全要动，
 * 且以后新增一处忘记传就会静默退回「全局当前库」，正是这次要消灭的串台。
 *
 * 这里把作用域做成**读时的覆盖层**：
 *   - 不在请求内（后台任务、启动、CLI）→ 读模块当前库，行为与 3-4 前完全一致；
 *   - 在请求内（`http/library-scope.ts` 解析完归属后 enterWith）→ 读该请求的库。
 * `getDb()` 的 Proxy 每次属性访问都经 `libraryPaths()`，于是一个库一条连接（`core/runtime-pool.ts`），
 * 两个用户同时看两个库不会互相顶掉连接。
 *
 * 用 enterWith 而不是 run：Fastify 的 onRequest 钩子返回后，handler 在**另一段**
 * 代码里执行，`run(..., done)` 的回调已经退栈。enterWith 会把 store 挂到当前异步资源上，
 * 钩子之后同一请求链上的 handler 都读得到；不同请求是不同的异步资源，互不污染
 * （`http/library-scope.test.ts` 有并发隔离用例守着这一点）。
 */
const requestScope = new AsyncLocalStorage<LibraryPaths>()

/** 当前可见的库路径（只读用途；需要改请走 applyLibrary / resetLibrary） */
export function libraryPaths(): LibraryPaths {
  return requestScope.getStore() ?? current
}

/**
 * 后台任务挂载的库（**忽略请求作用域**）。
 *
 * 与 `libraryPaths()` 的区别只有一个，但这个区别很容易踩：
 *   - `libraryPaths()` 在请求内回答「这次请求看哪个库」；
 *   - `mountedLibraryPaths()` 永远回答「扫描/同步/导入/迁移这些后台任务在哪个库上」。
 *
 * 判断「能不能对这个库发起写操作」必须用后者。用前者会得到一个恒真的比较
 * （作用域里的库永远是作用域自己），于是「对未挂载的库写」这条护栏形同不存在——
 * `http/library-scope.test.ts` 的权限矩阵用例就是被这一步卡住的。
 */
export function mountedLibraryPaths(): LibraryPaths {
  return current
}

/** 从注册表行构造路径集合（纯函数，池与作用域都靠它，避免两处各写一份拼法） */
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
 * 进入某个库的作用域（**只给请求用**）。
 *
 * 后台任务不要调：它们是全局单队列、绑在「当前挂载库」上的，进作用域反而会让
 * 一次扫描在一轮中途换了归属（`scanner/index.ts` 的归属保护会发现并整段放弃，
 * 表现成「扫描莫名其妙没生效」）。
 */
export function enterLibraryScope(paths: LibraryPaths): void {
  requestScope.enterWith(paths)
}

/**
 * 把一段**长任务**钉在指定库上跑（扫描专用）。
 *
 * 与 `enterLibraryScope` 的区别：那个是 `enterWith`（改当前异步链的环境，不收回，只给
 * 「钩子里进、handler 里读」这种同一请求的用法）；这里是 `run`（有明确边界，任务结束即失效）。
 *
 * 为什么扫描必须钉住（2026-12-15 真机事故）：`getDb()` 是**每次属性访问都重新解析**
 * `libraryPaths()` 的代理，而扫描是分钟级任务、中途有几十个 await。切库走的是
 * `applyLibraryPaths()`，改的是全局 `current` —— 于是「遍历的是 A 的目录、写入的是 B 的
 * 库」：某次扫描在 `lib = libraryPaths()` 拍完快照之后用户切了库，后面所有 UPSERT 都落进了
 * 新库。实测后果：`33333` 这个空库的 `library.db` 里躺着 `我的相册` 的全部 12196 条资产
 * （抽样 200 条路径，200 条在 lib1 下存在、0 条在 lib3 下存在），此后每次缩略图队列碰到它
 * 就是整片 `源文件不存在` 的 ERROR。
 *
 * 钉住之后「是否还被允许继续写」由调用方用 `mountedLibraryPaths()`（**忽略作用域**，
 * 永远回答「后台任务实际挂在哪个库」）单独判断——这正是它存在的原因。
 */
export function runWithLibrary<T>(paths: LibraryPaths, fn: () => T): T {
  return requestScope.run(paths, fn)
}

/** 当前是否在请求作用域内（诊断与测试用） */
export function inRequestScope(): boolean {
  return requestScope.getStore() !== undefined
}

/** 切到某个库（启动激活、切库、建库后激活都走这里） */
export function applyLibrary(lib: {
  id: number
  library_root: string
  cache_dir: string
  cookie_dir: string
}): void {
  current = libraryPathsOf(lib)
}

/** 回到无库状态（删除最后一个库后；前端整页刷新走首次引导） */
export function resetLibrary(): void {
  current = defaults()
}

/**
 * 测试专用：局部覆写路径。
 *
 * 存在的理由：现有测试大量用 `config.libraryRoot = tmp` / `config.dbPath = ...` 造隔离环境，
 * 3-5 之前投影还在，那些写法自动生效；本函数给新测试一个不依赖 config 的入口。
 * 生产代码不应调用（3-5 会用 lint 规则把 `config.*` 的赋值拦下来）。
 */
export function overridePathsForTest(patch: Partial<LibraryPaths>): void {
  current = { ...current, ...patch }
}
