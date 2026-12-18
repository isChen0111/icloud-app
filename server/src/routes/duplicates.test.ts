/**
 * 重复项路由：计数接口与缓存一致性
 *
 * 背景：顶栏提示、设置页卡片只需要三个计数，不应该为了显示「疑似重复 2 项」去拉并序列化
 * 三段完整列表；同时写操作后计数必须立刻反映新状态（缓存不能返回旧数据）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import Fastify from 'fastify'
import { config } from '../config.js'
import { closeDb, getDb } from '../db/index.js'
import { closeMetaDb, getLibraryById, getMetaDb } from '../db/libraries.js'
import { libraryPathsOf, runWithLibrary, type LibraryPaths } from '../core/libraryRuntime.js'
import { clearDuplicateReviewCache } from '../assets/duplicates.js'
import { registerDuplicateRoutes } from './duplicates.js'

interface DuplicateRouteHarness {
  app: Awaited<ReturnType<typeof Fastify>>
  cloudId: number
  importId: number
  done: () => Promise<void>
}

async function setupDuplicateHarness(): Promise<DuplicateRouteHarness> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'duplicates-route-'))
  const originalMetaPath = config.metaDbPath
  closeDb()
  closeMetaDb()
  config.metaDbPath = path.join(tmp, 'meta.db')
  const meta = getMetaDb()
  const now = new Date().toISOString()
  meta.prepare(`INSERT INTO users (id, username, is_super, created_at) VALUES (1, 'u', 1, ?)`).run(now)
  const cacheDir = path.join(tmp, 'cache')
  const cookieDir = path.join(cacheDir, 'cookies')
  fs.mkdirSync(cookieDir, { recursive: true })
  meta
    .prepare(
      `INSERT INTO libraries (id, name, library_root, cache_dir, cookie_dir, account, auth_status, created_at, owner_user_id)
       VALUES (1, '测试库', ?, ?, ?, NULL, 'none', ?, 1)`,
    )
    .run(path.join(tmp, 'photos'), cacheDir, cookieDir, now)
  const lib = getLibraryById(1)!
  const paths: LibraryPaths = libraryPathsOf(lib)
  let cloudId = 0
  let importId = 0
  runWithLibrary(paths, () => {
    const db = getDb()
    const dateLocal = '2026-01-01T00:00:00+08:00'
    const insert = db.prepare(
      `INSERT INTO assets (id, file_path, type, filename, source, taken_at_utc, taken_at_local,
         tz_offset_minutes, tz_source, date_source, date_confidence, date_precision, date_raw)
       VALUES (?, ?, 'photo', 'IMG_DUP.HEIC', ?, ?, ?, 480, 'exif', 'exif', 'high', 'second', ?)`,
    )
    insert.run(
      1,
      'icloud/2026/01/01/IMG_DUP.HEIC',
      'icloud',
      new Date(dateLocal).toISOString(),
      dateLocal,
      dateLocal,
    )
    insert.run(2, 'import/IMG_DUP.HEIC', 'import', new Date(dateLocal).toISOString(), dateLocal, dateLocal)
    cloudId = 1
    importId = 2
  })

  const app = Fastify({ logger: false })
  app.addHook('onRequest', (_req, _reply, done) => {
    runWithLibrary(paths, () => done())
  })
  await registerDuplicateRoutes(app)
  return {
    app,
    cloudId,
    importId,
    done: async () => {
      await app.close()
      closeDb()
      closeMetaDb()
      config.metaDbPath = originalMetaPath
      clearDuplicateReviewCache(paths.dbPath)
      try {
        fs.rmSync(tmp, { recursive: true, force: true })
      } catch {
        // Windows 偶发占用，交给系统清理
      }
    },
  }
}

test('GET /api/duplicates/counts 只返回计数；写操作后缓存失效、计数立即变化', async () => {
  const h = await setupDuplicateHarness()
  try {
    const countsRes = await h.app.inject({ method: 'GET', url: '/api/duplicates/counts' })
    assert.equal(countsRes.statusCode, 200)
    const counts = countsRes.json() as Record<string, unknown>
    assert.deepEqual(counts, { suspectedCount: 1, resolvedCount: 0, ignoredCount: 0 })
    assert.equal('items' in counts, false, '轻量接口不携带列表')

    const fullRes = await h.app.inject({ method: 'GET', url: '/api/duplicates' })
    assert.equal(fullRes.statusCode, 200)
    const full = fullRes.json() as { items: unknown[]; suspectedCount: number }
    assert.equal(full.items.length, 1)
    assert.equal(full.suspectedCount, 1)

    // 写操作走缓存失效：确认重复后从待确认挪到已确认
    const markRes = await h.app.inject({
      method: 'POST',
      url: `/api/duplicates/${h.importId}`,
      payload: { keepId: h.cloudId },
    })
    assert.equal(markRes.statusCode, 200)
    assert.deepEqual(markRes.json(), { ok: true, suspectedCount: 0, resolvedCount: 1, ignoredCount: 0 })

    const afterMark = await h.app.inject({ method: 'GET', url: '/api/duplicates/counts' })
    assert.deepEqual(afterMark.json(), { suspectedCount: 0, resolvedCount: 1, ignoredCount: 0 })
    const fullAfterMark = await h.app.inject({ method: 'GET', url: '/api/duplicates' })
    const reviewAfterMark = fullAfterMark.json() as { items: unknown[]; resolved: unknown[] }
    assert.equal(reviewAfterMark.items.length, 0)
    assert.equal(reviewAfterMark.resolved.length, 1)

    // 再解除标记：回到待确认
    const delRes = await h.app.inject({ method: 'DELETE', url: `/api/duplicates/${h.importId}` })
    assert.equal(delRes.statusCode, 200)
    assert.deepEqual(delRes.json(), {
      ok: true,
      changed: true,
      suspectedCount: 1,
      resolvedCount: 0,
      ignoredCount: 0,
    })
  } finally {
    await h.done()
  }
})
