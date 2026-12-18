/**
 * 测试专用的库作用域辅助（不进生产构建，tsconfig.build 已排除 src/test-utils）。
 *
 * 生产运行时的 `libraryPaths()` 只接受显式 `runWithLibrary()`，没有任何默认回退。
 * 那些直接调用扫描/缩略图/迁移模块的单测不经过 HTTP 入口，所以由这里：
 *   1. 维护一份「测试当前路径」（每个测试进程独立，初始值也在系统临时目录，不碰真实库）；
 *   2. 用 `testInLibrary()` 把整条测试（含其派生的异步任务）包进 `runWithLibrary()` 作用域；
 *   3. 提供 `overridePathsForTest()` 修改测试当前路径，用来在单测里模拟不同库/路径。
 *
 * 注意：`testInLibrary()` 绑定的是同一个可变对象，`overridePathsForTest()` 原地改字段；
 * 因此同一个测试内调用 `overridePathsForTest` 切换路径后，后续直接调用会读到新路径
 * （生产路径上的 `LibraryPaths` 由请求/任务作用域固定，不会原地变化）。
 */
import os from 'node:os'
import path from 'node:path'
import nodeTest, { type TestContext } from 'node:test'
import { runWithLibrary, type LibraryPaths } from '../core/libraryRuntime.js'

const baseDir = path.join(os.tmpdir(), `icloud-test-library-${process.pid}`)
const INITIAL: LibraryPaths = {
  libraryId: null,
  root: path.join(baseDir, 'PhotoLib'),
  cacheDir: path.join(baseDir, 'cache'),
  dbPath: path.join(baseDir, 'cache', 'library.db'),
  cookieDir: '',
}

/** 当前测试进程的当前路径对象（同一测试内可被 overridePathsForTest 原地修改） */
const currentPaths: LibraryPaths = { ...INITIAL }

/** 测试初始路径的快照（用于顶层捕获 original 再恢复，不指向真实项目目录） */
export function initialTestLibraryPaths(): LibraryPaths {
  return { ...INITIAL }
}

/** 修改当前测试路径（浅合并，与改造前测试辅助语义一致） */
export function overridePathsForTest(patch: Partial<LibraryPaths>): void {
  Object.assign(currentPaths, patch)
}

/** 恢复测试初始路径 */
export function resetPathsForTest(): void {
  Object.assign(currentPaths, INITIAL)
}

/** 把一个 node:test 用例包进测试库作用域；每个用例开始前恢复初始路径 */
export function testInLibrary(
  name: string,
  fn: (t: TestContext) => void | Promise<void>,
): void {
  nodeTest(name, (t) => {
    resetPathsForTest()
    return runWithLibrary(currentPaths, () => fn(t))
  })
}