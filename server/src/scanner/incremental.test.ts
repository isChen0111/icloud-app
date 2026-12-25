/**
 * ADR-0014：事件驱动增量登记（显式路径输入，不再按清单做轮询 diff）
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import sharp from 'sharp'
import { config } from '../config.js'
import {
  testInLibrary as test,
  initialTestLibraryPaths,
  overridePathsForTest,
} from '../test-utils/libraryScope.js'
import { closeDb, getDb } from '../db/index.js'
import { getDataVersion } from '../db/dataVersion.js'
import { runIncrementalRegister, runScan, scanProgress } from './index.js'
import { readManifestHeader, readMediaManifest, validateManifest } from './manifest.js'
import { clearThumbnailQueue, getThumbnailProgress, waitForThumbnailIdle } from '../pipeline/queue.js'

const originalConfig = {
  root: initialTestLibraryPaths().root,
  cacheDir: initialTestLibraryPaths().cacheDir,
  dbPath: initialTestLibraryPaths().dbPath,
  scanLimit: config.scanLimit,
}

interface Env {
  root: string
  dir: string
}

function setup(): Env {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'icloud-scan-incremental-'))
  const root = path.join(dir, 'photos')
  fs.mkdirSync(root, { recursive: true })
  fs.mkdirSync(path.join(dir, 'cache'), { recursive: true })
  overridePathsForTest({ root })
  overridePathsForTest({ cacheDir: path.join(dir, 'cache') })
  overridePathsForTest({ dbPath: path.join(dir, 'library.db') })
  config.scanLimit = 0
  return { root, dir }
}

function teardown(env: Env): void {
  try {
    clearThumbnailQueue()
  } catch {
    // 作用域可能已关闭，忽略清理失败
  }
  closeDb()
  overridePathsForTest({ root: originalConfig.root })
  overridePathsForTest({ cacheDir: originalConfig.cacheDir })
  overridePathsForTest({ dbPath: originalConfig.dbPath })
  config.scanLimit = originalConfig.scanLimit
  fs.rmSync(env.dir, { recursive: true, force: true })
}

async function writeJpeg(absPath: string, width = 64): Promise<void> {
  fs.mkdirSync(path.dirname(absPath), { recursive: true })
  await sharp({ create: { width, height: width, channels: 3, background: '#808080' } })
    .jpeg()
    .toFile(absPath)
}

function assetCount(): number {
  return (getDb().prepare(`SELECT COUNT(*) AS c FROM assets`).get() as { c: number }).c
}

test('增量登记（import）：按落位路径入库、更新清单、推进 dataVersion 且不改进度 runId', async () => {
  const env = setup()
  try {
    const a = path.join(env.root, 'import', '2026', '12', '25', 'A.jpg')
    const b = path.join(env.root, 'import', '2026', '12', '25', 'B.jpg')
    await writeJpeg(a)
    await writeJpeg(b)
    // 先跑一轮完整扫描建立完整清单头
    await runScan('startup', { allowSkipUnchanged: true, enqueueThumbnails: false })
    const db = getDb()
    assert.equal(assetCount(), 2)

    const beforeVersion = getDataVersion(db)
    const beforeRunId = scanProgress.runId
    const c = path.join(env.root, 'import', '2026', '12', '26', 'C.jpg')
    await writeJpeg(c)
    const res = await runIncrementalRegister('import', ['不存在的路径.jpg', c, c], {
      enqueueThumbnails: false,
    })
    assert.deepEqual(res, { checked: 1, written: 1 })
    assert.equal(assetCount(), 3, '只登记新落位的 C，重复/不存在路径被忽略')
    assert.ok(getDataVersion(db) > beforeVersion, '增量登记推进 dataVersion')
    assert.equal(scanProgress.runId, beforeRunId, '增量登记不写扫描进度 runId')
    assert.equal(readMediaManifest(db).size, 3, '清单同步补入新文件')
    assert.equal(readManifestHeader(db)?.complete, true, '清单头保持完整')
    assert.equal(
      validateManifest(db, { traversalComplete: true, statFailedCount: 0, scanLimit: 0 }).ok,
      true,
      '增量登记后清单覆盖仍与 assets 一致',
    )

    // 收尾完整扫描走无变化快路径（增量登记已把新文件记入清单，不重复全库探测）
    const versionAfterInc = getDataVersion(db)
    await runScan('startup', { allowSkipUnchanged: true, enqueueThumbnails: false })
    assert.equal(scanProgress.message, '照片库无变化，跳过扫描')
    assert.equal(getDataVersion(db), versionAfterInc, '完整扫描无变化不再次推进版本')
  } finally {
    teardown(env)
  }
})

test('增量登记（sync）：只登记明确传入的路径，不扫描未传入文件，空路径零写入', async () => {
  const env = setup()
  try {
    const a = path.join(env.root, 'icloud', '2026', '12', '25', 'A.jpg')
    await writeJpeg(a)
    await runScan('startup', { allowSkipUnchanged: true, enqueueThumbnails: false })
    const db = getDb()
    const beforeVersion = getDataVersion(db)
    const beforeChanges = (db.prepare(`SELECT total_changes() AS c`).get() as { c: number }).c

    // 空路径：不探测、不写库、不推进版本
    const none = await runIncrementalRegister('sync', [], { enqueueThumbnails: false })
    assert.deepEqual(none, { checked: 0, written: 0 })
    const afterNoneChanges = (db.prepare(`SELECT total_changes() AS c`).get() as { c: number }).c
    assert.equal(afterNoneChanges, beforeChanges, '无路径时零写入')
    assert.equal(getDataVersion(db), beforeVersion)

    // 同时存在 B（传入）与 C（未传入）：只登记 B，不替调用方做整库 diff
    const b = path.join(env.root, 'icloud', '2026', '12', '26', 'B.jpg')
    const c = path.join(env.root, 'icloud', '2026', '12', '26', 'C.jpg')
    await writeJpeg(b)
    await writeJpeg(c)
    const added = await runIncrementalRegister('sync', [b], { enqueueThumbnails: false })
    assert.deepEqual(added, { checked: 1, written: 1 })
    assert.equal(assetCount(), 2)
    assert.ok(getDataVersion(db) > beforeVersion)
    assert.equal(readMediaManifest(db).size, 2)
    assert.equal(
      readMediaManifest(db).has('icloud/2026/12/26/C.jpg'),
      false,
      '未传入路径不由增量登记顺手扫进来（交给 watcher/收尾扫描）',
    )
  } finally {
    teardown(env)
  }
})

test('增量登记（import）：默认唤醒缩略图队列并补完待办', async () => {
  const env = setup()
  try {
    const c = path.join(env.root, 'import', '2026', '12', '26', 'C.jpg')
    await writeJpeg(c)
    const res = await runIncrementalRegister('import', [c])
    assert.deepEqual(res, { checked: 1, written: 1 })
    await waitForThumbnailIdle()
    const row = getDb().prepare(`SELECT thumb_status FROM assets`).get() as { thumb_status: string }
    assert.equal(row.thumb_status, 'done')
    assert.equal(getThumbnailProgress().pending, 0)
  } finally {
    teardown(env)
  }
})
