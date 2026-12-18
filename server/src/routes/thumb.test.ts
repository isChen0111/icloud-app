/**
 * 缩略图库作用域校验（libMismatch）
 *
 * 背景：资产 id 是**库内自增**，`/api/thumb/:id` 只按 id 查当前库。前端在 URL 上带
 * `lib=<库id>` 让浏览器按库分桶缓存，后端据此拒绝「不属于当前库」的请求。
 *
 * 这里只钉判定本身（纯函数，不碰 DB）：
 *  - 缺省必须放行（前端拿到第一份 /api/stats 之前不知道库 id，那段窗口要能出图）
 *  - 非法值必须拒绝（`Number('')` 是 0、`Number('1.5')` 非整数，都不能当成合法库）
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
import { resourceProfile } from '../core/resources.js'
import { runInteractiveThumbnail } from '../pipeline/queue.js'
import { libMismatch, registerThumbRoutes } from './thumb.js'

test('lib 缺省 → 不校验（退回旧的共享缓存行为）', () => {
  assert.equal(libMismatch(undefined, 18), false)
  assert.equal(libMismatch(undefined, null), false)
})

test('lib 与当前激活库一致 → 放行', () => {
  assert.equal(libMismatch('18', 18), false)
  assert.equal(libMismatch('19', 19), false)
})

test('lib 与当前激活库不一致 → 拒绝（切库瞬间的旧请求必须打回）', () => {
  assert.equal(libMismatch('18', 19), true)
  // 当前无激活库时，任何带 lib 的请求都找不到归属
  assert.equal(libMismatch('18', null), true)
})

test('lib 不是整数 → 拒绝（空串 / 小数 / 非数字都不能当成库 id）', () => {
  assert.equal(libMismatch('', 18), true, "Number('') === 0，不能误判为库 0")
  assert.equal(libMismatch('1.5', 18), true)
  assert.equal(libMismatch('abc', 18), true)
  assert.equal(libMismatch('18abc', 18), true, 'Number("18abc") 是 NaN，不能放行')
})

interface ThumbHarness {
  app: Awaited<ReturnType<typeof Fastify>>
  paths: LibraryPaths
  cacheDir: string
  done: () => Promise<void>
}

async function setupThumbHarness(): Promise<ThumbHarness> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'thumb-route-'))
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
  fs.mkdirSync(path.join(cacheDir, 'thumbs', 'grid'), { recursive: true })
  fs.mkdirSync(path.join(cacheDir, 'thumbs', 'detail'), { recursive: true })
  meta
    .prepare(
      `INSERT INTO libraries (id, name, library_root, cache_dir, cookie_dir, account, auth_status, created_at, owner_user_id)
       VALUES (1, '测试库', ?, ?, ?, NULL, 'none', ?, 1)`,
    )
    .run(path.join(tmp, 'photos'), cacheDir, cookieDir, now)
  const lib = getLibraryById(1)!
  const paths = libraryPathsOf(lib)
  runWithLibrary(paths, () => {
    const db = getDb()
    const dateLocal = '2026-01-01T00:00:00+08:00'
    const insert = db.prepare(
      `INSERT INTO assets (id, file_path, type, filename, source, taken_at_utc, taken_at_local,
         tz_offset_minutes, tz_source, date_source, date_confidence, date_precision, date_raw)
       VALUES (?, ?, ?, ?, 'import', ?, ?, 480, 'exif', 'exif', 'high', 'second', ?)`,
    )
    insert.run(1, 'import/a.jpg', 'photo', 'a.jpg', new Date(dateLocal).toISOString(), dateLocal, dateLocal)
    insert.run(2, 'import/b.mp4', 'video', 'b.mp4', new Date(dateLocal).toISOString(), dateLocal, dateLocal)
    insert.run(3, 'import/c.jpg', 'photo', 'c.jpg', new Date(dateLocal).toISOString(), dateLocal, dateLocal)
  })
  const app = Fastify({ logger: false })
  app.addHook('onRequest', (_req, _reply, done) => {
    runWithLibrary(paths, () => done())
  })
  await registerThumbRoutes(app)
  return {
    app,
    paths,
    cacheDir,
    done: async () => {
      await app.close()
      closeDb()
      closeMetaDb()
      config.metaDbPath = originalMetaPath
      try {
        fs.rmSync(tmp, { recursive: true, force: true })
      } catch {
        // Windows 偶发占用，交给系统清理
      }
    },
  }
}

/** 占满缩略图生成槽位，缓存命中请求不应被阻塞 */
async function occupyThumbQueue(paths: LibraryPaths): Promise<() => Promise<void>> {
  const budget = Math.max(1, resourceProfile.thumb.total)
  const release: (() => void)[] = []
  const blockers = runWithLibrary(paths, () =>
    Array.from({ length: budget }, () =>
      runInteractiveThumbnail(
        () =>
          new Promise<void>((resolve) => {
            release.push(resolve)
          }),
      ),
    ),
  )
  for (let i = 0; i < 100 && release.length < budget; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.equal(release.length, budget, '占位任务应全部开始执行')
  return async () => {
    for (const done of release) done()
    await Promise.all(blockers)
  }
}

test('/api/thumb 与 poster：缓存命中直出，不进入生成队列；ETag/304 与库校验保持', async () => {
  const h = await setupThumbHarness()
  const gridHits = path.join(h.cacheDir, 'thumbs', 'grid')
  const detailFile = path.join(h.cacheDir, 'thumbs', 'detail', '1.webp')
  fs.writeFileSync(path.join(gridHits, '1.webp'), 'cached-grid-image')
  fs.writeFileSync(detailFile, 'cached-detail-image')
  const old = new Date(Date.now() - 2 * 60 * 60 * 1000)
  fs.utimesSync(detailFile, old, old)
  fs.writeFileSync(path.join(gridHits, '2.webp'), 'cached-poster-image')

  const releaseQueue = await occupyThumbQueue(h.paths)
  try {
    const raced = await Promise.race([
      h.app.inject({ method: 'GET', url: '/api/thumb/1?size=grid&lib=1' }),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 400)),
    ])
    assert.ok(raced, '缓存命中不得等待已占满的缩略图生成队列')
    assert.equal(raced!.statusCode, 200)
    assert.equal(raced!.headers['content-type'], 'image/webp')
    assert.equal(raced!.headers['cache-control'], 'private, max-age=31536000')
    assert.equal(raced!.body, 'cached-grid-image')
    const etag = String(raced!.headers.etag)
    assert.ok(etag.startsWith('"') && etag.endsWith('"'))

    const notModified = await h.app.inject({
      method: 'GET',
      url: '/api/thumb/1?size=grid&lib=1',
      headers: { 'if-none-match': etag },
    })
    assert.equal(notModified.statusCode, 304)
    assert.equal(notModified.body, '')

    const poster = await Promise.race([
      h.app.inject({ method: 'GET', url: '/api/video/2/poster?size=grid&lib=1' }),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 400)),
    ])
    assert.ok(poster, '视频封面缓存命中同样不得排生成队列')
    assert.equal(poster!.statusCode, 200)
    assert.equal(poster!.body, 'cached-poster-image')

    // 跨库校验先于缓存路径：即使文件存在，lib 不匹配仍回 404
    const wrongLib = await h.app.inject({ method: 'GET', url: '/api/thumb/1?size=grid&lib=2' })
    assert.equal(wrongLib.statusCode, 404)
    assert.equal(wrongLib.body.includes('cached-grid-image'), false)

    // 详情缓存命中仍要刷新访问时间（否则会被保留期清理误删）
    const detailRes = await h.app.inject({ method: 'GET', url: '/api/thumb/1?size=detail&lib=1' })
    assert.equal(detailRes.statusCode, 200)
    assert.ok(fs.statSync(detailFile).mtimeMs > old.getTime() + 60 * 60 * 1000, 'detail mtime 应被刷新')

    // 未命中仍必须排队：队列未释放前请求保持 pending
    const missPromise = h.app.inject({ method: 'GET', url: '/api/thumb/3?size=grid&lib=1' })
    const missEarly = await Promise.race([
      missPromise.then(() => 'settled'),
      new Promise<string>((resolve) => setTimeout(() => resolve('pending'), 100)),
    ])
    assert.equal(missEarly, 'pending', '缓存未命中应进入生成队列等待')
    await releaseQueue()
    await missPromise
  } finally {
    await releaseQueue()
    await h.done()
  }
})
