/**
 * 导入编排链路：终态必须晚于落库扫描（审查 C-06，2026-11-02）
 *
 * 旧实现里 `importDirectory` 归置完最后一个文件就把 `status='done'` 写掉，
 * 而落库的 `runScan` 还在后面（要几秒到几十秒）。前端一看到 done 就停轮询、刷新统计，
 * 此时 `assets` 表一行都没有 —— 用户看到「导入完成」，照片墙却是空的，必须手动刷新。
 *
 * 这条不变量只有跑完整条编排链才看得出来，所以这里不 mock：
 * 真建一个临时库 → 真跑 startLocalImport → 真跑 runScan → 在「观察到终态的那一瞬」
 * 立刻查 assets 表。撤掉 C-06 的改动，`assetsAtDone` 会是 0，用例直接红。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import sharp from 'sharp'
import {
  testInLibrary as test,
  initialTestLibraryPaths,
  overridePathsForTest,
} from '../test-utils/libraryScope.js'
import { closeDb, getDb } from '../db/index.js'
import { startLocalImport, startUploadImport } from './index.js'
import { importStateOf, isImportBusy, resetImportState } from './state.js'
import { stopAllWatchers } from '../scanner/watcher.js'
import { pendingScanCountOf, scanProgressOf } from '../scanner/state.js'
import { clearThumbnailQueue, waitForThumbnailIdle } from '../pipeline/queue.js'
import { acquireLibraryOperation, libraryOperationHolder } from '../core/libraryOperationLease.js'
import type { LibraryRow } from '../db/libraries.js'

/** 用例期间改写测试作用域路径，结束后恢复成初始值 */
const original = {
  root: initialTestLibraryPaths().root,
  cacheDir: initialTestLibraryPaths().cacheDir,
  dbPath: initialTestLibraryPaths().dbPath,
}

function countAssets(): number {
  return (getDb().prepare('SELECT COUNT(*) AS c FROM assets').get() as { c: number }).c
}

test('C-06：观察到 status=done 的那一刻，照片已经入库', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'import-pipeline-'))
  const libRoot = path.join(dir, 'lib')
  const src = path.join(dir, 'src')
  try {
    fs.mkdirSync(libRoot, { recursive: true })
    fs.mkdirSync(src, { recursive: true })
    for (let i = 1; i <= 3; i++) {
      await sharp({ create: { width: 6, height: 6, channels: 3, background: '#808080' } })
        .jpeg()
        .toFile(path.join(src, `P_${i}.jpg`))
    }
    const cacheDir = path.join(dir, 'cache')
    overridePathsForTest({ root: libRoot })
    overridePathsForTest({ cacheDir })
    overridePathsForTest({ dbPath: path.join(cacheDir, 'library.db') })

    resetImportState(1)
    // 只用到 library_root（派生 import/ 目标根），其余字段与本用例无关
    const lib = {
      id: 1,
      library_root: libRoot,
      cache_dir: cacheDir,
      cookie_dir: path.join(dir, 'cookies'),
    } as unknown as LibraryRow
    assert.equal(startLocalImport(lib, src, 'copy').ok, true)
    assert.equal(libraryOperationHolder(1), 'import', '导入启动后应持有同库操作租约')
    const syncConflict = acquireLibraryOperation(1, 'sync')
    assert.equal(syncConflict.ok, false, '本地导入期间同库同步应被租约拒绝')
    if (!syncConflict.ok) assert.equal(syncConflict.heldBy, 'import')

    let sawScanning = false
    let assetsAtDone: number | null = null
    for (let i = 0; i < 4000; i++) {
      if (importStateOf(1).phase === 'scanning') sawScanning = true
      if (importStateOf(1).finishedAt != null) {
        assetsAtDone = (getDb().prepare('SELECT COUNT(*) AS c FROM assets').get() as { c: number }).c
        break
      }
      await new Promise((resolve) => setTimeout(resolve, 1))
    }

    assert.ok(assetsAtDone !== null, '导入应在合理时间内结束')
    assert.equal(importStateOf(1).status, 'done')
    assert.equal(assetsAtDone, 3, 'status 变 done 时必须已经入库（C-06 的核心不变量）')
    assert.equal(sawScanning, true, '中间应经过 phase=scanning 这个阶段')
    assert.equal(importStateOf(1).phase, 'idle', '终态写回后阶段复位')
    assert.equal(isImportBusy(), false, '结束后忙碌位必须释放，否则切库/删库全被卡死')
    assert.equal(libraryOperationHolder(1), null, '导入终态后必须释放同库操作租约')
  } finally {
    // 先等流水线真正收尾（落库扫描结束）再拆环境：
    // 用例失败时（比如断言在 scanning 阶段就红）流水线还在跑，它的 finally 会 startWatcher()，
    // 若不等待，清理后监听会被重新拉起来——而且指向已恢复的 config，即真实的照片库。
    for (let i = 0; i < 600; i++) {
      if (!isImportBusy() && scanProgressOf(1).status !== 'scanning') break
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    // watcher 会一直持有临时目录的句柄，必须先停；缩略图队列同理（本用例扫出了 3 个待生成项）
    stopAllWatchers()
    clearThumbnailQueue(1)
    await waitForThumbnailIdle()
    resetImportState(1)
    closeDb()
    overridePathsForTest({ root: original.root })
    overridePathsForTest({ cacheDir: original.cacheDir })
    overridePathsForTest({ dbPath: original.dbPath })
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

/**
 * 边导边看：归置期间就要做增量登记，照片墙不必等到全部归置结束。
 *
 * 断言方式是「在 phase 仍是 copying 时观察到库内扫描链出现增量登记任务」：
 * 200 个文件逐个归置期间，投递泵的毫秒级合批会派发增量登记；
 * 不再派发整库 runScan（runId 不变），收尾全量扫描只兜底。
 */
test('导入归置期间派发增量登记：copying 阶段就触发登记，收尾全量扫描兜底', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'import-periodic-'))
  const libRoot = path.join(dir, 'lib')
  const src = path.join(dir, 'src')
  const N = 200
  // 文件够多才有一轮增量登记能在归置结束前被触发（3 个文件的拷贝比触发阈值还快）
  for (let i = 1; i <= N; i++) {
    fs.mkdirSync(src, { recursive: true })
    await sharp({ create: { width: 6, height: 6, channels: 3, background: '#808080' } })
      .jpeg()
      .toFile(path.join(src, `P_${String(i).padStart(3, '0')}.jpg`))
  }
  try {
    const cacheDir = path.join(dir, 'cache')
    overridePathsForTest({ root: libRoot })
    overridePathsForTest({ cacheDir })
    overridePathsForTest({ dbPath: path.join(cacheDir, 'library.db') })

    resetImportState(1)
    const lib = {
      id: 1,
      library_root: libRoot,
      cache_dir: cacheDir,
      cookie_dir: path.join(dir, 'cookies'),
    } as unknown as LibraryRow
    const runIdStart = scanProgressOf(1).runId
    let runIdWhileCopying = runIdStart
    let sawIncrementalWhileCopying = false

    assert.equal(startLocalImport(lib, src, 'copy').ok, true)
    for (let i = 0; i < 20_000; i++) {
      if (importStateOf(1).phase === 'copying') {
        runIdWhileCopying = Math.max(runIdWhileCopying, scanProgressOf(1).runId)
        if (pendingScanCountOf(1) > 0) sawIncrementalWhileCopying = true
      }
      if (importStateOf(1).finishedAt != null) break
      await new Promise((resolve) => setTimeout(resolve, 1))
    }

    assert.equal(
      sawIncrementalWhileCopying,
      true,
      '归置阶段内必须已派发增量登记（否则照片墙要等到全部归置完）',
    )
    assert.equal(runIdWhileCopying, runIdStart, '归置阶段不再派发整库 runScan，只做增量登记')
    assert.equal(countAssets(), N, '结尾的最终扫描仍要把照片全部收进来')
    assert.equal(importStateOf(1).status, 'done')
  } finally {
    for (let i = 0; i < 600; i++) {
      if (!isImportBusy() && scanProgressOf(1).status !== 'scanning' && pendingScanCountOf(1) === 0) break
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    stopAllWatchers()
    clearThumbnailQueue(1)
    await waitForThumbnailIdle()
    resetImportState(1)
    closeDb()
    overridePathsForTest({ root: original.root })
    overridePathsForTest({ cacheDir: original.cacheDir })
    overridePathsForTest({ dbPath: original.dbPath })
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('startLocalImport：领域层拒绝同库已有同步租约', () => {
  const held = acquireLibraryOperation(2, 'sync')
  assert.equal(held.ok, true)
  try {
    const lib = {
      id: 2,
      library_root: path.join(os.tmpdir(), 'lease-lib-2-empty'),
      cache_dir: path.join(os.tmpdir(), 'lease-cache-2-empty'),
      cookie_dir: path.join(os.tmpdir(), 'lease-cookie-2-empty'),
    } as unknown as LibraryRow
    const r = startLocalImport(lib, path.join(os.tmpdir(), 'lease-src-2-empty'), 'copy')
    assert.equal(r.ok, false)
    assert.match(r.message, /同步任务执行中/)
    assert.equal(libraryOperationHolder(2), 'sync', '被拒绝不得影响已有租约')
  } finally {
    if (held.ok) held.lease.release()
  }
})

test('上传导入预占搬运租约：流式接收阶段即挡住同库同步，流水线终态释放', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'import-upload-lease-'))
  const libRoot = path.join(dir, 'lib')
  const cacheDir = path.join(dir, 'cache')
  const tmpDir = path.join(dir, 'upload-tmp')
  try {
    fs.mkdirSync(path.join(tmpDir, 'trip', '2026', '01', '02'), { recursive: true })
    await sharp({ create: { width: 6, height: 6, channels: 3, background: '#808080' } })
      .jpeg()
      .toFile(path.join(tmpDir, 'trip', '2026', '01', '02', 'U_1.jpg'))
    overridePathsForTest({ root: libRoot })
    overridePathsForTest({ cacheDir })
    overridePathsForTest({ dbPath: path.join(cacheDir, 'library.db') })
    resetImportState(1)
    const lib = {
      id: 1,
      library_root: libRoot,
      cache_dir: cacheDir,
      cookie_dir: path.join(dir, 'cookies'),
    } as unknown as LibraryRow

    // 模拟上传路由：开始接收文件流前先占住同库操作租约
    const reserved = acquireLibraryOperation(1, 'import')
    assert.equal(reserved.ok, true)
    if (!reserved.ok) return
    const syncDuringUpload = acquireLibraryOperation(1, 'sync')
    assert.equal(syncDuringUpload.ok, false, '上传流式接收阶段同库同步必须被拒绝')
    if (!syncDuringUpload.ok) assert.equal(syncDuringUpload.heldBy, 'import')

    const started = startUploadImport(lib, tmpDir, [], undefined, reserved.lease)
    assert.equal(started.ok, true)
    assert.equal(libraryOperationHolder(1), 'import')

    for (let i = 0; i < 4000; i++) {
      if (importStateOf(1).finishedAt != null) break
      await new Promise((resolve) => setTimeout(resolve, 1))
    }
    assert.equal(importStateOf(1).status, 'done')
    assert.equal(countAssets(), 1)
    assert.equal(libraryOperationHolder(1), null, '上传导入流水线终态必须释放提前占住的租约')
  } finally {
    for (let i = 0; i < 600; i++) {
      if (!isImportBusy() && scanProgressOf(1).status !== 'scanning' && pendingScanCountOf(1) === 0) break
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    stopAllWatchers()
    clearThumbnailQueue(1)
    await waitForThumbnailIdle()
    resetImportState(1)
    closeDb()
    overridePathsForTest({ root: original.root })
    overridePathsForTest({ cacheDir: original.cacheDir })
    overridePathsForTest({ dbPath: original.dbPath })
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
