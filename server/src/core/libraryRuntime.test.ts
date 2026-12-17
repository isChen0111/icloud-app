/**
 * LibraryRuntime 测试（多库架构重构）
 *
 * 钉住四件事：
 *   ① 无库时路径与改造前 config 初值一致（dbPath = cacheDir/library.db）
 *   ② libraryPathsOf 从库行派生四个路径，dbPath 跟着 cache 目录走
 *   ③ runWithLibrary 绑定作用域；同步/异步续体都读到绑定库，互不串台
 *   ④ 作用域结束（含异常）后自动回到无库 fallback，不泄漏到下一次执行
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import {
  inRequestScope,
  libraryPaths,
  libraryPathsOf,
  overridePathsForTest,
  resetPathsForTest,
  runWithLibrary,
} from './libraryRuntime.js'
import { dataRoot } from './dataRoot.js'
import { config } from '../config.js'

test('runtime: 无库时是改造前的默认路径', () => {
  resetPathsForTest()
  const p = libraryPaths()
  assert.equal(p.libraryId, null)
  assert.equal(p.root, dataRoot.photoLibDir)
  assert.equal(p.cacheDir, dataRoot.cacheDir)
  assert.equal(p.dbPath, path.join(dataRoot.cacheDir, 'library.db'))
})

test('runtime: libraryPathsOf 四个路径都由库行派生，dbPath 跟着 cache 目录走', () => {
  const p = libraryPathsOf({
    id: 7,
    library_root: 'D:/PhotoLib/lib7',
    cache_dir: 'D:/PhotoLib/cache7',
    cookie_dir: 'D:/PhotoLib/cache7/cookies',
  })
  assert.deepEqual(p, {
    libraryId: 7,
    root: 'D:/PhotoLib/lib7',
    cacheDir: 'D:/PhotoLib/cache7',
    dbPath: path.join('D:/PhotoLib/cache7', 'library.db'),
    cookieDir: 'D:/PhotoLib/cache7/cookies',
  })
})

test('runtime: config 上不再有库路径字段', () => {
  // 投影是为了让老代码平稳过渡；现在老代码全迁完了，字段必须消失。
  // 留着它，下一个人写 `config.libraryRoot` 就会又造出一个「看起来能用」的旁路。
  const c = config as unknown as Record<string, unknown>
  assert.equal('libraryRoot' in c, false, 'config 不应再有 libraryRoot')
  assert.equal('cacheDir' in c, false, 'config 不应再有 cacheDir')
  assert.equal('dbPath' in c, false, 'config 不应再有 dbPath')
})

test('runtime: overridePathsForTest 只改给定字段，其余保持', () => {
  resetPathsForTest()
  overridePathsForTest({ root: '/tmp/libX' })
  assert.equal(libraryPaths().root, '/tmp/libX')
  assert.equal(libraryPaths().libraryId, null, '局部覆写不应动库 id')
  resetPathsForTest()
  assert.equal(libraryPaths().root, dataRoot.photoLibDir)
})

test('runtime: runWithLibrary 在同步回调内绑定，回调结束后不泄漏', () => {
  resetPathsForTest()
  const libA = libraryPathsOf({ id: 9, library_root: '/l9', cache_dir: '/c9', cookie_dir: '/c9/ck' })
  assert.equal(inRequestScope(), false)
  const inside = runWithLibrary(libA, () => {
    assert.equal(inRequestScope(), true)
    return libraryPaths()
  })
  assert.equal(inside.libraryId, 9)
  assert.equal(inside.root, '/l9')
  assert.equal(inRequestScope(), false, '回调结束后作用域自动失效')
  assert.equal(libraryPaths().libraryId, null)
})

test('runtime: 异步并发执行各自绑定互不串台', async () => {
  resetPathsForTest()
  const libA = libraryPathsOf({ id: 1, library_root: '/la', cache_dir: '/ca', cookie_dir: '/ca/ck' })
  const libB = libraryPathsOf({ id: 2, library_root: '/lb', cache_dir: '/cb', cookie_dir: '/cb/ck' })
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
  const runA = runWithLibrary(libA, async () => {
    await sleep(20)
    return libraryPaths().libraryId
  })
  const runB = runWithLibrary(libB, async () => {
    await sleep(5)
    return libraryPaths().libraryId
  })
  assert.deepEqual(await Promise.all([runA, runB]), [1, 2])
  assert.equal(libraryPaths().libraryId, null)
})

test('runtime: 回调抛异常后作用域仍然清理', () => {
  resetPathsForTest()
  const libA = libraryPathsOf({ id: 3, library_root: '/l3', cache_dir: '/c3', cookie_dir: '/c3/ck' })
  assert.throws(() =>
    runWithLibrary(libA, () => {
      throw new Error('boom')
    }),
  )
  assert.equal(libraryPaths().libraryId, null)
})

test('runtime: 非测试运行时无作用域直接抛 LIBRARY_SCOPE_MISSING，不回退默认路径', () => {
  const saved = process.env.NODE_TEST_CONTEXT
  delete process.env.NODE_TEST_CONTEXT
  try {
    assert.throws(
      () => libraryPaths(),
      (err: unknown) =>
        err instanceof Error &&
        (err as Error & { code?: string }).code === 'LIBRARY_SCOPE_MISSING',
      '生产路径漏绑库必须立即失败，而不是静默落到默认路径',
    )
    const lib = libraryPathsOf({ id: 7, library_root: '/l7', cache_dir: '/c7', cookie_dir: '/c7/ck' })
    assert.equal(
      runWithLibrary(lib, () => libraryPaths().libraryId),
      7,
      '只要显式绑定作用域，严格模式仍正常工作',
    )
    assert.throws(
      () => overridePathsForTest({ root: '/tmp/nope' }),
      /node --test/,
      '测试覆写入口也不能在生产运行时使用',
    )
  } finally {
    if (saved !== undefined) process.env.NODE_TEST_CONTEXT = saved
  }
})