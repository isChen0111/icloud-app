/**
 * 资产详情路由：前后邻居与序号（行值比较版本）
 *
 * 回归点：同一 taken_at_utc 下按 id 破序，prev / next 不能漏/重；
 * 已确认重复（dup_of 非空）不参与邻居与总序号；来源筛选口径一致。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import Fastify from 'fastify'
import { closeDb, getDb } from '../db/index.js'
import { runWithLibrary, type LibraryPaths } from '../core/libraryRuntime.js'
import { registerAssetRoutes } from './assets.js'

test('GET /api/assets/:id：同刻按 id 破序的 prev/next/position 与筛选、重复排除口径正确', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'assets-detail-'))
  const paths: LibraryPaths = {
    libraryId: 1,
    root: path.join(tmp, 'photos'),
    cacheDir: path.join(tmp, 'cache'),
    dbPath: path.join(tmp, 'cache', 'library.db'),
    cookieDir: path.join(tmp, 'cookies'),
  }
  fs.mkdirSync(paths.cacheDir, { recursive: true })
  try {
    await runWithLibrary(paths, async () => {
      const db = getDb()
      const insert = db.prepare(
        `INSERT INTO assets
          (id, file_path, type, filename, source, taken_at_utc, taken_at_local,
           tz_offset_minutes, tz_source, date_source, date_confidence, date_precision,
           file_mtime, dup_of)
         VALUES (?, ?, ?, ?, ?, ?, ?, 480, 'exif', 'exif-datetime', 'high', 'second', ?, ?)`,
      )
      insert.run(
        1,
        'icloud/2026/01/01/IMG_1.HEIC',
        'photo',
        'IMG_1.HEIC',
        'icloud',
        '2026-01-01T00:00:00.000Z',
        '2026-01-01T08:00:00+08:00',
        101,
        null,
      )
      insert.run(
        2,
        'icloud/2026/01/02/IMG_2.HEIC',
        'photo',
        'IMG_2.HEIC',
        'icloud',
        '2026-01-02T00:00:00.000Z',
        '2026-01-02T08:00:00+08:00',
        102,
        null,
      )
      insert.run(
        3,
        'import/2026/01/02/IMG_3.HEIC',
        'photo',
        'IMG_3.HEIC',
        'import',
        '2026-01-02T00:00:00.000Z',
        '2026-01-02T08:00:00+08:00',
        103,
        null,
      )
      insert.run(
        4,
        'icloud/2026/01/02/IMG_4.MOV',
        'video',
        'IMG_4.MOV',
        'icloud',
        '2026-01-02T00:00:00.000Z',
        '2026-01-02T08:00:00+08:00',
        104,
        null,
      )
      // 更新的重复项必须被排除，不能成为 id=4 的 prev
      insert.run(
        5,
        'import/2026/01/03/IMG_5.HEIC',
        'photo',
        'IMG_5.HEIC',
        'import',
        '2026-01-03T00:00:00.000Z',
        '2026-01-03T08:00:00+08:00',
        105,
        2,
      )

      const app = Fastify({ logger: false })
      await registerAssetRoutes(app)
      await app.ready()
      try {
        const mid = await app.inject({ method: 'GET', url: '/api/assets/3' })
        assert.equal(mid.statusCode, 200)
        const midBody = mid.json()
        assert.equal(midBody.prevId, 4)
        assert.equal(midBody.nextId, 2)
        assert.equal(midBody.position, 2)
        assert.equal(midBody.total, 4)

        const filtered = await app.inject({ method: 'GET', url: '/api/assets/2?source=icloud' })
        assert.equal(filtered.statusCode, 200)
        const filteredBody = filtered.json()
        assert.equal(filteredBody.prevId, 4)
        assert.equal(filteredBody.nextId, 1)
        assert.equal(filteredBody.position, 2)
        assert.equal(filteredBody.total, 3)

        const newest = await app.inject({ method: 'GET', url: '/api/assets/4' })
        assert.equal(newest.json().prevId, null)
        assert.equal(newest.json().nextId, 3)
        assert.equal(newest.json().position, 1)
      } finally {
        await app.close()
      }
    })
  } finally {
    closeDb()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
