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
import { deleteAssetById } from './reconcile.js'
import { readManifestHeader, readMediaManifest } from './manifest.js'
import { markAsImported } from '../migrate/candidates.js'
import { getDataVersion } from '../db/dataVersion.js'
import {
  clearThumbnailQueue,
  getThumbnailProgress,
  queueSize,
  waitForThumbnailIdle,
} from '../pipeline/queue.js'
import { thumbCachePath } from '../pipeline/thumbnails.js'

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'icloud-scan-manifest-'))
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
  // 先挂起并取消本库缩略图懒加载，避免异步定时器在临时库删除后又触发读取/重建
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

test('manifest 集成：第二次自动扫描无变化直接跳过，不写库', async () => {
  const env = setup()
  try {
    await writeJpeg(path.join(env.root, 'icloud', '2026', '12', '16', 'A.jpg'))
    await runScan('startup', { allowSkipUnchanged: true, enqueueThumbnails: false })
    assert.equal(readManifestHeader(getDb())?.complete, true)
    assert.equal(readMediaManifest(getDb()).size, 1)
    assert.equal(
      (
        getDb().prepare(`SELECT COUNT(*) AS c FROM app_meta WHERE key = 'scan_fingerprint_v1'`).get() as {
          c: number
        }
      ).c,
      0,
      '清单体系已独立，扫描不得再写入已废弃的 scan_fingerprint_v1 兼容记录',
    )
    assert.equal(scanProgress.status, 'done')
    assert.equal(scanProgress.assetsChanged, true, '首轮入库有变化')
    const versionAfterFirst = getDataVersion(getDb())
    assert.ok(versionAfterFirst > 0, '真实入库推进 dataVersion')

    const before = (getDb().prepare(`SELECT total_changes() AS c`).get() as { c: number }).c
    await runScan('startup', { allowSkipUnchanged: true, enqueueThumbnails: false })
    const after = (getDb().prepare(`SELECT total_changes() AS c`).get() as { c: number }).c
    assert.equal(after, before, '无变化跳过不应写库')
    assert.equal(scanProgress.message, '照片库无变化，跳过扫描')
    assert.equal(scanProgress.assetsChanged, false, '无变化快速通道必须标记无改动，前端不重建照片墙')
    assert.equal(getDataVersion(getDb()), versionAfterFirst, '无变化扫描不推进 dataVersion')
  } finally {
    teardown(env)
  }
})

test('manifest 集成：清单覆盖不一致时回退完整扫描并重建清单', async () => {
  const env = setup()
  try {
    await writeJpeg(path.join(env.root, 'icloud', '2026', '12', '16', 'A.jpg'))
    await runScan('startup', { allowSkipUnchanged: true, enqueueThumbnails: false })
    const db = getDb()
    // 人为删掉清单行：下次校验应发现「资产主文件不在清单中」→ 回退完整扫描
    db.prepare(`DELETE FROM media_manifest`).run()
    await runScan('startup', { allowSkipUnchanged: true, enqueueThumbnails: false })
    assert.equal(scanProgress.message.startsWith('扫描完成'), true)
    assert.equal(readMediaManifest(db).size, 1)
    assert.equal(readManifestHeader(db)?.complete, true)
  } finally {
    teardown(env)
  }
})

test('manifest 集成：强制重探忽略签名复用，可修复异常元数据', async () => {
  const env = setup()
  try {
    const abs = path.join(env.root, 'icloud', '2026', '12', '16', 'A.jpg')
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    await sharp({ create: { width: 64, height: 64, channels: 3, background: '#808080' } })
      .jpeg()
      .withMetadata({ orientation: 6 })
      .toFile(abs)
    await runScan('manual', { enqueueThumbnails: false })
    const db = getDb()
    const row = db.prepare(`SELECT id, orientation FROM assets`).get() as {
      id: number
      orientation: number | null
    }
    assert.equal(row.orientation, 6, '首次扫描写入 EXIF 方向')
    // 模拟元数据损坏（文件本身没变、签名仍命中）
    db.prepare(`UPDATE assets SET orientation = NULL WHERE id = ?`).run(row.id)

    // 普通完整对账复用签名，不重新探测 → 不会修复
    await runScan('manual', { allowSkipUnchanged: false, reuseManifest: true, enqueueThumbnails: false })
    const afterReuse = db.prepare(`SELECT orientation FROM assets WHERE id = ?`).get(row.id) as {
      orientation: number | null
    }
    assert.equal(afterReuse.orientation, null)

    // 强制重探 → 重新读元数据并写回
    await runScan('manual', { forceReprobe: true, enqueueThumbnails: false })
    const afterForce = db.prepare(`SELECT orientation FROM assets WHERE id = ?`).get(row.id) as {
      orientation: number | null
    }
    assert.equal(afterForce.orientation, 6)
  } finally {
    teardown(env)
  }
})

test('ADR-0014：扫描收尾不再全库批量入队，pending 留在数据库由队列懒加载', async () => {
  const env = setup()
  try {
    await writeJpeg(path.join(env.root, 'icloud', '2026', '12', '16', 'A.jpg'))
    await writeJpeg(path.join(env.root, 'icloud', '2026', '12', '16', 'B.jpg'))
    await writeJpeg(path.join(env.root, 'icloud', '2026', '12', '16', 'C.jpg'))
    // 模拟 --no-thumbs/测试隔离：登记写入 pending，但扫描收尾不产生任何队列任务
    await runScan('manual', { enqueueThumbnails: false })
    assert.equal(queueSize(), 0, '扫描结束不得残留批量入队的缩略图任务')
    const progress = getThumbnailProgress()
    assert.equal(progress.pending, 3, '待办以数据库 thumb_status=pending 保留')
    const ids = (getDb().prepare(`SELECT id FROM assets ORDER BY id`).all() as { id: number }[]).map(
      (r) => r.id,
    )
    const cacheDir = path.join(env.dir, 'cache')
    for (const id of ids) {
      assert.equal(fs.existsSync(thumbCachePath('grid', id, cacheDir)), false)
    }
  } finally {
    teardown(env)
  }
})

test('ADR-0014：登记写入后唤醒队列，由懒加载把缩略图补完', async () => {
  const env = setup()
  try {
    await writeJpeg(path.join(env.root, 'icloud', '2026', '12', '16', 'A.jpg'))
    await runScan('manual') // 默认唤醒缩略图队列
    await waitForThumbnailIdle()
    const db = getDb()
    const row = db.prepare(`SELECT id, thumb_status FROM assets`).get() as {
      id: number
      thumb_status: string
    }
    assert.equal(row.thumb_status, 'done')
    assert.equal(fs.existsSync(thumbCachePath('grid', row.id, path.join(env.dir, 'cache'))), true)
    assert.equal(getThumbnailProgress().pending, 0)
  } finally {
    teardown(env)
  }
})

test('manifest 集成：deleteAssetById 同步删除清单，下一次自动扫描不再误报删除', async () => {
  const env = setup()
  try {
    const abs = path.join(env.root, 'icloud', '2026', '12', '16', 'A.jpg')
    await writeJpeg(abs)
    await runScan('startup', { allowSkipUnchanged: true, enqueueThumbnails: false })
    const db = getDb()
    const row = db.prepare(`SELECT id FROM assets`).get() as { id: number }
    const beforeDelete = getDataVersion(db)
    fs.rmSync(abs, { force: true })
    deleteAssetById(row.id)
    assert.equal(readMediaManifest(db).size, 0)
    assert.ok(getDataVersion(db) > beforeDelete, '删除资产推进 dataVersion')

    await runScan('startup', { allowSkipUnchanged: true, enqueueThumbnails: false })
    assert.equal(scanProgress.message, '照片库无变化，跳过扫描')
  } finally {
    teardown(env)
  }
})

test('manifest 集成：markAsImported 迁移清单键，迁移后自动扫描无差异', async () => {
  const env = setup()
  try {
    const oldAbs = path.join(env.root, 'icloud', '2026', '12', '16', 'A.jpg')
    await writeJpeg(oldAbs)
    await runScan('startup', { allowSkipUnchanged: true, enqueueThumbnails: false })
    const db = getDb()
    const row = db.prepare(`SELECT id, file_path FROM assets`).get() as {
      id: number
      file_path: string
    }
    const newRel = path.join('import', '2026', '12', '16', 'A.jpg')
    const newAbs = path.join(env.root, newRel)
    fs.mkdirSync(path.dirname(newAbs), { recursive: true })
    fs.renameSync(oldAbs, newAbs)
    markAsImported(row.id, newRel)

    assert.equal(readMediaManifest(db).has('import/2026/12/16/A.jpg'), true)
    assert.equal(readMediaManifest(db).has(row.file_path.replace(/\\/g, '/')), false)

    await runScan('startup', { allowSkipUnchanged: true, enqueueThumbnails: false })
    assert.equal(scanProgress.message, '照片库无变化，跳过扫描')
  } finally {
    teardown(env)
  }
})
