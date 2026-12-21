/**
 * 切库快速通道（目录指纹）：没变化就跳过整库扫描，有变化才完整扫。
 *
 * 用真实临时库跑 runScan：首次完整扫描写入指纹 → 再切回来直接跳过 →
 * 新增/删除媒体文件会打破指纹并重新入库；非媒体文件不影响。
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
import { runScan, scanProgress } from './index.js'
import { readStoredFingerprint } from './fingerprint.js'

const original = {
  root: initialTestLibraryPaths().root,
  cacheDir: initialTestLibraryPaths().cacheDir,
  dbPath: initialTestLibraryPaths().dbPath,
  scanLimit: config.scanLimit,
}

function setup(): { root: string; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'icloud-scan-fp-'))
  const root = path.join(dir, 'photos')
  fs.mkdirSync(root, { recursive: true })
  fs.mkdirSync(path.join(dir, 'cache'), { recursive: true })
  overridePathsForTest({ root })
  overridePathsForTest({ cacheDir: path.join(dir, 'cache') })
  overridePathsForTest({ dbPath: path.join(dir, 'library.db') })
  config.scanLimit = 0
  return { root, dir }
}

function teardown(env: { dir: string }): void {
  closeDb()
  overridePathsForTest({ root: original.root })
  overridePathsForTest({ cacheDir: original.cacheDir })
  overridePathsForTest({ dbPath: original.dbPath })
  config.scanLimit = original.scanLimit
  fs.rmSync(env.dir, { recursive: true, force: true })
}

async function writeJpeg(absPath: string, size: number): Promise<void> {
  fs.mkdirSync(path.dirname(absPath), { recursive: true })
  await sharp({ create: { width: size, height: size, channels: 3, background: '#808080' } })
    .jpeg()
    .toFile(absPath)
}

function assetCount(): number {
  return (getDb().prepare(`SELECT COUNT(*) AS c FROM assets`).get() as { c: number }).c
}

test('切库快速通道：指纹一致跳过扫描；增删媒体后完整扫描并刷新指纹', async () => {
  const env = setup()
  try {
    const day = path.join(env.root, 'icloud', '2026', '01', '02')
    const p1 = path.join(day, 'IMG_1.jpg')
    await writeJpeg(p1, 4)

    // 首次完整扫描（切库也能触发，但没有指纹时必须完整扫）
    await runScan('switch', { skipIfUnchanged: true, enqueueThumbnails: false })
    assert.match(scanProgress.message, /^扫描完成/)
    assert.equal(assetCount(), 1)
    const saved = readStoredFingerprint(getDb())
    assert.ok(saved, '完整扫描完成后应写入目录指纹')
    assert.equal(saved.mediaFiles, 1)

    // 无变化再切回：跳过扫描，不重复遍历/入库
    await runScan('switch', { skipIfUnchanged: true, enqueueThumbnails: false })
    assert.equal(scanProgress.message, '照片库无变化，跳过扫描')
    assert.equal(assetCount(), 1)

    // 新增非媒体文件（.txt）不影响指纹：仍然跳过
    fs.writeFileSync(path.join(day, 'note.txt'), 'hello')
    await runScan('switch', { skipIfUnchanged: true, enqueueThumbnails: false })
    assert.equal(scanProgress.message, '照片库无变化，跳过扫描')

    // 新增一张媒体文件：指纹变化 → 完整扫描，入库 2 张并刷新指纹
    await writeJpeg(path.join(day, 'IMG_2.jpg'), 5)
    await runScan('switch', { skipIfUnchanged: true, enqueueThumbnails: false })
    assert.match(scanProgress.message, /^扫描完成/)
    assert.equal(assetCount(), 2)
    assert.equal(readStoredFingerprint(getDb())?.mediaFiles, 2)

    // 删除一张：指纹变化 → 完整扫描 + 删除对账
    fs.rmSync(p1)
    await runScan('switch', { skipIfUnchanged: true, enqueueThumbnails: false })
    assert.match(scanProgress.message, /^扫描完成/)
    assert.equal(assetCount(), 1)
    assert.equal(readStoredFingerprint(getDb())?.mediaFiles, 1)
  } finally {
    teardown(env)
  }
})

test('切库快速通道：不传 skipIfUnchanged 时即使没变化也走完整扫描（启动/手动兜底）', async () => {
  const env = setup()
  try {
    await writeJpeg(path.join(env.root, 'icloud', '2026', '01', '02', 'IMG_1.jpg'), 4)
    await runScan('manual', { enqueueThumbnails: false })
    assert.ok(readStoredFingerprint(getDb()))
    await runScan('manual', { enqueueThumbnails: false })
    assert.match(scanProgress.message, /^扫描完成/)
  } finally {
    teardown(env)
  }
})
