/**
 * LibraryRuntime 测试（多库架构重构）
 *
 * 钉住四件事：
 *   ① libraryPathsOf 从库行派生四个路径，dbPath 跟着 cache 目录走
 *   ② 任何时候无作用域都抛 LIBRARY_SCOPE_MISSING（不再有测试环境变量回退/默认路径）
 *   ③ runWithLibrary 绑定作用域；同步/异步续体都读到绑定库，互不串台
 *   ④ 作用域结束（含异常）后自动回到无作用域，不泄漏到下一次执行
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  inRequestScope,
  libraryPaths,
  libraryPathsOf,
  runWithLibrary,
  type LibraryPaths,
} from './libraryRuntime.js'

const RUNTIME_SOURCE = fs.readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), 'libraryRuntime.ts'),
  'utf8',
)

function isScopeMissing(err: unknown): boolean {
  return err instanceof Error && (err as Error & { code?: string }).code === 'LIBRARY_SCOPE_MISSING'
}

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

test('runtime: 无作用域一律抛 LIBRARY_SCOPE_MISSING（测试环境变量也不回退）', () => {
  assert.equal(inRequestScope(), false)
  assert.throws(
    () => libraryPaths(),
    (err: unknown) => isScopeMissing(err),
    '即使 NODE_TEST_CONTEXT 存在，没有显式作用域也必须失败',
  )
})

function stripComments(source: string): string {
  let inBlock = false
  return source
    .split('\n')
    .map((line) => {
      let out = ''
      let i = 0
      while (i < line.length) {
        if (inBlock) {
          const end = line.indexOf('*/', i)
          if (end === -1) return out
          inBlock = false
          i = end + 2
          continue
        }
        if (line.startsWith('/*', i)) {
          inBlock = true
          i += 2
          continue
        }
        if (line.startsWith('//', i)) break
        out += line[i]
        i++
      }
      return out
    })
    .join('\n')
}

test('runtime: 生产运行时源码不包含任何默认路径/测试回退后门', () => {
  const code = stripComments(RUNTIME_SOURCE)
  for (const banned of [
    'NODE_TEST_CONTEXT',
    'overridePathsForTest',
    'resetPathsForTest',
    'fallback',
    'dataRoot',
  ]) {
    assert.equal(code.includes(banned), false, `libraryRuntime.ts 代码不应再出现 ${banned}`)
  }
})

test('runtime: config 上不再有库路径字段', async () => {
  const { config } = await import('../config.js')
  const c = config as unknown as Record<string, unknown>
  assert.equal('libraryRoot' in c, false, 'config 不应再有 libraryRoot')
  assert.equal('cacheDir' in c, false, 'config 不应再有 cacheDir')
  assert.equal('dbPath' in c, false, 'config 不应再有 dbPath')
})

test('runtime: runWithLibrary 在同步回调内绑定，回调结束后不泄漏', () => {
  const libA: LibraryPaths = {
    libraryId: 9,
    root: '/l9',
    cacheDir: '/c9',
    dbPath: '/c9/library.db',
    cookieDir: '/c9/ck',
  }
  const inside = runWithLibrary(libA, () => {
    assert.equal(inRequestScope(), true)
    return libraryPaths()
  })
  assert.equal(inside, libA)
  assert.equal(inRequestScope(), false, '回调结束后作用域自动失效')
  assert.throws(() => libraryPaths(), isScopeMissing)
})

test('runtime: 异步并发执行各自绑定互不串台', async () => {
  const libA: LibraryPaths = {
    libraryId: 1,
    root: '/la',
    cacheDir: '/ca',
    dbPath: '/ca/library.db',
    cookieDir: '/ca/ck',
  }
  const libB: LibraryPaths = {
    libraryId: 2,
    root: '/lb',
    cacheDir: '/cb',
    dbPath: '/cb/library.db',
    cookieDir: '/cb/ck',
  }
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
  assert.equal(inRequestScope(), false)
  assert.throws(() => libraryPaths(), isScopeMissing)
})

test('runtime: 回调抛异常后作用域仍然清理', () => {
  const libA: LibraryPaths = {
    libraryId: 3,
    root: '/l3',
    cacheDir: '/c3',
    dbPath: '/c3/library.db',
    cookieDir: '',
  }
  assert.throws(() =>
    runWithLibrary(libA, () => {
      throw new Error('boom')
    }),
  )
  assert.equal(inRequestScope(), false)
  assert.throws(() => libraryPaths(), isScopeMissing)
})
