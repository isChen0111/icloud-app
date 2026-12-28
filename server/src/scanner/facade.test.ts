/**
 * 扫描/监听门面的行为边界测试
 *
 * 门面的价值在于把「模式切换顺序」与「监听句柄常驻」固定下来：
 *   - 维护模式作用域进入/退出都不重建监听（代数不变），自身搬迁路径标记到当前库；
 *   - 落位采集会话 finish 后回到普通监听（代数不变）并真正跑完收尾扫描；
 *   - 重复 exit / dispose 幂等，不因异常路径把监听状态弄坏。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { closeDb } from '../db/index.js'
import { libraryPaths } from '../core/libraryRuntime.js'
import { testInLibrary as test, overridePathsForTest } from '../test-utils/libraryScope.js'
import {
  enterLibraryMaintenanceWatch,
  scanProgress,
  startLibraryWatch,
  startSettledRegistration,
  stopAllLibraryWatches,
} from './facade.js'
import {
  currentWatcherGeneration,
  isWatcherActive,
  isWatcherMaintenance,
  selfMutationCount,
} from './watcher.js'

function waitHandleRelease(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 150))
}

test('维护模式作用域：原地进入/退出、标记自搬路径、恢复普通监听且不重建句柄', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'facade-maint-'))
  const lib = libraryPaths()
  const prevRoot = lib.root

  t.after(async () => {
    stopAllLibraryWatches()
    closeDb()
    overridePathsForTest({ root: prevRoot })
    await waitHandleRelease()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  overridePathsForTest({ root: dir, dbPath: path.join(dir, 'cache', 'library.db') })
  startLibraryWatch(lib)
  const gen = currentWatcherGeneration(lib)
  assert.equal(isWatcherActive(lib), true)
  assert.equal(isWatcherMaintenance(lib), false)

  const scope = enterLibraryMaintenanceWatch(lib)
  assert.equal(isWatcherMaintenance(lib), true, '进入作用域后应处于维护模式')
  assert.equal(currentWatcherGeneration(lib), gen, '进入维护模式不得重建监听句柄')
  scope.markSelfMutations([path.join(dir, 'a.jpg'), path.join(dir, 'b.jpg')])
  assert.equal(selfMutationCount(lib), 2, '自身搬迁的源/目标路径都应登记到当前库')

  scope.exit()
  assert.equal(isWatcherMaintenance(lib), false, '退出作用域后应恢复普通监听')
  assert.equal(isWatcherActive(lib), true, '退出后监听继续常驻')
  assert.equal(currentWatcherGeneration(lib), gen, '退出维护模式不得 stop/重建监听句柄')
  scope.exit()
  assert.equal(currentWatcherGeneration(lib), gen, '重复 exit 必须幂等')
})

test('落位采集会话：finish 切回普通监听、flush 后执行收尾扫描，全程不换句柄', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'facade-collect-'))
  const cacheDir = path.join(dir, 'cache')
  const lib = libraryPaths()
  const prev = {
    root: lib.root,
    cacheDir: lib.cacheDir,
    dbPath: lib.dbPath,
  }

  t.after(async () => {
    stopAllLibraryWatches()
    closeDb()
    overridePathsForTest({
      root: prev.root,
      cacheDir: prev.cacheDir,
      dbPath: prev.dbPath,
    })
    await waitHandleRelease()
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  fs.mkdirSync(dir, { recursive: true })
  overridePathsForTest({ root: dir, cacheDir, dbPath: path.join(cacheDir, 'library.db') })
  startLibraryWatch(lib)
  const gen = currentWatcherGeneration(lib)

  const session = startSettledRegistration(lib, 'sync', {
    ignorePath: (p) => p.endsWith('own.jpg'),
    filterSettledPaths: (paths) => paths.filter((p) => !p.endsWith('own.jpg')),
  })
  assert.equal(isWatcherActive(lib), true, '采集模式仍保持监听常驻')
  assert.equal(currentWatcherGeneration(lib), gen, '进入采集模式不得重建监听句柄')

  await session.finish('sync')
  assert.equal(isWatcherActive(lib), true, '收尾后监听仍常驻')
  assert.equal(isWatcherMaintenance(lib), false, '收尾后应回到普通监听模式')
  assert.equal(currentWatcherGeneration(lib), gen, '收尾切回普通监听不得重建句柄')
  assert.equal(scanProgress.status, 'done', 'finish 最后必须执行一次完整扫描')
  assert.equal(scanProgress.source, 'sync', '收尾扫描来源应与落位采集链路一致')
  session.dispose()
})
