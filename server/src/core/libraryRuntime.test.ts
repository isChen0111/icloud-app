/**
 * LibraryRuntime 测试（阶段 3-3）
 *
 * 钉住三件事：
 *   ① applyLibrary / resetLibrary 是唯一切换入口，路径口径与改造前一致（dbPath = cacheDir/library.db）
 *   ② config 的三个路径字段是**投影**，读写都落在同一份运行时状态上
 *   ③ 默认值（无库状态）与改造前 config 初值逐字一致，避免「没库时路径变了」这种隐性回归
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { applyLibrary, libraryPaths, overridePathsForTest, resetLibrary } from './libraryRuntime.js'
import { projectRoot } from './projectRoot.js'
import { config } from '../config.js'

test('runtime: 无库时是改造前的默认路径', () => {
  resetLibrary()
  const p = libraryPaths()
  assert.equal(p.libraryId, null)
  assert.equal(p.root, path.join(projectRoot, 'PhotoLib'))
  assert.equal(p.cacheDir, path.join(projectRoot, 'server', 'cache'))
  assert.equal(p.dbPath, path.join(projectRoot, 'server', 'cache', 'library.db'))
})

test('runtime: 切库后四个路径都由库行派生，dbPath 跟着 cache 目录走', () => {
  applyLibrary({
    id: 7,
    library_root: 'D:/PhotoLib/lib7',
    cache_dir: 'D:/PhotoLib/cache7',
    cookie_dir: 'D:/PhotoLib/cache7/cookies',
  })
  const p = libraryPaths()
  assert.deepEqual(p, {
    libraryId: 7,
    root: 'D:/PhotoLib/lib7',
    cacheDir: 'D:/PhotoLib/cache7',
    dbPath: path.join('D:/PhotoLib/cache7', 'library.db'),
    cookieDir: 'D:/PhotoLib/cache7/cookies',
  })
  resetLibrary()
})

test('runtime: config 上不再有库路径字段（阶段 3-5 已拆掉投影）', () => {
  // 投影是为了让 3-5 之前的老代码平稳过渡；现在老代码全迁完了，字段必须消失。
  // 留着它，下一个人写 `config.libraryRoot` 就会又造出一个「看起来能用」的旁路。
  const c = config as unknown as Record<string, unknown>
  assert.equal('libraryRoot' in c, false, 'config 不应再有 libraryRoot')
  assert.equal('cacheDir' in c, false, 'config 不应再有 cacheDir')
  assert.equal('dbPath' in c, false, 'config 不应再有 dbPath')
})

test('runtime: overridePathsForTest 只改给定字段，其余保持', () => {
  resetLibrary()
  overridePathsForTest({ root: '/tmp/libX' })
  assert.equal(libraryPaths().root, '/tmp/libX')
  assert.equal(libraryPaths().libraryId, null, '局部覆写不应动库 id')
  resetLibrary()
})

test('runtime: resetLibrary 回到无库状态（删掉最后一个库的场景）', () => {
  applyLibrary({ id: 9, library_root: '/l9', cache_dir: '/c9', cookie_dir: '/c9/ck' })
  assert.equal(libraryPaths().libraryId, 9)
  resetLibrary()
  assert.equal(libraryPaths().libraryId, null)
  assert.equal(libraryPaths().root, path.join(projectRoot, 'PhotoLib'))
})
