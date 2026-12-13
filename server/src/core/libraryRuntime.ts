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

/** 当前激活库路径（只读用途；需要改请走 applyLibrary / resetLibrary） */
export function libraryPaths(): LibraryPaths {
  return current
}

/** 切到某个库（启动激活、切库、建库后激活都走这里） */
export function applyLibrary(lib: { id: number; library_root: string; cache_dir: string; cookie_dir: string }): void {
  current = {
    libraryId: lib.id,
    root: lib.library_root,
    cacheDir: lib.cache_dir,
    dbPath: path.join(lib.cache_dir, 'library.db'),
    cookieDir: lib.cookie_dir,
  }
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
