/**
 * 扫描排队计数与删库守卫（2026-12-18）
 *
 * runScan 会把新一轮挂到同库上一轮扫描链的后面。在「上一轮刚结束、下一轮还没开始执行」
 * 的间隙，scanProgress.status 可能仍是 done，但队列里确实还有一轮待执行。
 * 删库/转移/删照片的守卫必须能识别这个间隙（pending 计数），否则会误放行，
 * 让排队中的扫描在已删除的库目录上继续执行。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { config } from '../config.js'
import { libraryPaths, runWithLibrary, type LibraryPaths } from '../core/libraryRuntime.js'
import { testInLibrary as test, overridePathsForTest } from '../test-utils/libraryScope.js'
import { closeDb } from '../db/index.js'
import { assertIdle, isJobBusy } from '../core/jobs.js'
import {
  markScanPending,
  pendingScanCountOf,
  resetAllScanStatesForTest,
  resetScanState,
  scanProgress,
  scanProgressOf,
} from './state.js'
import { disposeLibraryScan } from './facade.js'
import { runScan } from './index.js'

test('disposeLibraryScan：同时释放扫描链与扫描状态', () => {
  const paths: LibraryPaths = {
    libraryId: 77,
    root: path.join(os.tmpdir(), 'scan-dispose-photos'),
    cacheDir: path.join(os.tmpdir(), 'scan-dispose-cache'),
    dbPath: path.join(os.tmpdir(), 'scan-dispose-cache', 'library.db'),
    cookieDir: '',
  }
  resetAllScanStatesForTest()
  try {
    runWithLibrary(paths, () => {
      resetScanState(77)
      scanProgressOf(77).status = 'done'
      scanProgressOf(77).totalFiles = 12
      markScanPending(77, 1)
    })
    disposeLibraryScan(77)
    assert.equal(pendingScanCountOf(77), 0)
    const state = scanProgressOf(77)
    assert.equal(state.status, 'idle')
    assert.equal(state.totalFiles, 0)
  } finally {
    resetAllScanStatesForTest()
  }
})

test('扫描刚入队、status 尚未变为 scanning 时，守卫仍能识别扫描忙碌', async () => {
  const original = { ...libraryPaths() }
  const originalScanLimit = config.scanLimit
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-pending-'))
  const root = path.join(dir, 'photos')
  const cacheDir = path.join(dir, 'cache')
  fs.mkdirSync(root, { recursive: true })
  fs.mkdirSync(cacheDir, { recursive: true })

  const paths: LibraryPaths = {
    libraryId: 77,
    root,
    cacheDir,
    dbPath: path.join(cacheDir, 'library.db'),
    cookieDir: '',
  }
  overridePathsForTest(paths)
  config.scanLimit = 0
  resetAllScanStatesForTest()

  try {
    const snapshot = runWithLibrary(paths, () => {
      const scan = runScan('manual', { enqueueThumbnails: false })
      // 同步快照：此时扫描还挂在微任务队列里，status 尚未进入 scanning
      return {
        scan,
        status: scanProgress.status,
        pending: pendingScanCountOf(77),
        busy: isJobBusy('scan'),
        guard: assertIdle('delete', { nameOf: () => '排队扫描测试库' }),
      }
    })

    assert.equal(snapshot.pending, 1, 'runScan 返回时排队扫描计数应已同步 +1')
    assert.equal(snapshot.busy, true, '即使 status 未更新，isJobBusy(scan) 也必须为 true')
    assert.equal(
      snapshot.guard,
      '照片库「排队扫描测试库」扫描进行中，请稍候再删除',
      '删库守卫必须拦住排队中的扫描',
    )

    await snapshot.scan
    runWithLibrary(paths, () => {
      assert.equal(pendingScanCountOf(77), 0, '扫描结束后 pending 计数应归零')
      assert.equal(isJobBusy('scan'), false)
      assert.equal(assertIdle('delete'), null)
    })
  } finally {
    closeDb()
    resetAllScanStatesForTest()
    overridePathsForTest({
      libraryId: original.libraryId,
      root: original.root,
      cacheDir: original.cacheDir,
      dbPath: original.dbPath,
    })
    config.scanLimit = originalScanLimit
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      // Windows 偶发占用
    }
  }
})
