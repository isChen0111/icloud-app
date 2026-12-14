/**
 * 「名下没有库」的读闸（2026-12-14，S3 收尾补）
 *
 * 守的是一个**已实测存在过**的越权：
 *   零库账号（刚建好还没分库）`GET /api/assets` 回 200，读到的是**当前挂载库**的照片。
 *
 * 成因不是解析错了，而是「没有库」这条分支放行之后，handler 里的 `getDb()` /
 * `libraryPaths()` 是 Proxy，会退回到 `current`（后台任务挂载的那个库，全局单例）。
 * 挂载库属于谁取决于最后是谁点的「切库」——于是刚建好的家庭账号能直接翻别人的相册。
 *
 * 所以这组用例的关注点和 `library-scope.test.ts` 略有不同：那组守「库与权限取同一次」，
 * 这组守「没有库时不许拿挂载库兜底」。三条：
 *   ① 内容读 → 409 `NO_LIBRARY_SCOPE`（不是 200 静默读到别人）
 *   ② 统计 → 200 但零值（前端启动就轮询它，回 409 会把任务 store 打成「后端离线」）
 *   ③ 有库的人完全不受影响（否则这不是修洞，是把正常浏览关了）
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Fastify, { type FastifyInstance } from 'fastify'
import { config } from '../config.js'
import { getDb } from '../db/index.js'
import { closeMetaDb, getMetaDb } from '../db/libraries.js'
import { bootstrapSuper } from '../core/registry/bootstrap.js'
import { issueSession } from '../core/registry/sessions.js'
import { createUser } from '../core/registry/users.js'
import { applyLibrary } from '../core/libraryRuntime.js'
import { registerSession } from './session.js'
import { registerValidation } from '../core/validation.js'
import { registerLibraryScope } from './library-scope.js'
import { registerStatsRoutes } from '../routes/stats.js'

interface Harness {
  app: Awaited<ReturnType<typeof buildApp>>
  /** 有 1 个库（就是挂载库）的人 */
  ownerToken: string
  /** 账号存在但名下 0 个库的人 */
  lonerToken: string
  done: () => void
}

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false })
  registerValidation(app)
  await registerSession(app)
  await registerLibraryScope(app)
  await registerStatsRoutes(app)
  // 探针：与 `/api/assets` 完全同一种取数方式（getDb → 挂载库），
  // 返回 dbMarker 才能证明「handler 到底读到了哪个库的数据」——只看状态码会漏掉
  // 「回了 200 但读到别人的库」这种更糟的情况。
  app.get('/api/assets', async () => {
    const probe = getDb().prepare(`SELECT v FROM probe LIMIT 1`).get() as { v: string } | undefined
    return { dbMarker: probe?.v ?? null }
  })
  await app.ready()
  return app
}

async function setup(): Promise<Harness> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zerolib-'))
  const original = config.metaDbPath
  closeMetaDb()
  config.metaDbPath = path.join(tmp, 'meta.db')

  const owner = bootstrapSuper().superUser
  const loner = createUser({ username: 'loner', password: 'test-pass' })

  // 一个库，属于 owner，且是**挂载库**（模拟「owner 刚点过切库」的全局状态）
  const cacheDir = path.join(tmp, 'lib1')
  fs.mkdirSync(path.join(cacheDir, 'cookies'), { recursive: true })
  getMetaDb()
    .prepare(
      `INSERT INTO libraries (id, name, library_root, cache_dir, cookie_dir, account, auth_status, created_at, active, owner_user_id)
       VALUES (1, '主人的库', ?, ?, ?, NULL, 'none', ?, 1, ?)`,
    )
    .run(
      path.join(tmp, 'photos1'),
      cacheDir,
      path.join(cacheDir, 'cookies'),
      new Date().toISOString(),
      owner.id,
    )

  const lib = {
    id: 1,
    library_root: path.join(tmp, 'photos1'),
    cache_dir: cacheDir,
    cookie_dir: path.join(cacheDir, 'cookies'),
  }
  applyLibrary(lib)

  // 在挂载库里写一行标记。必须走 enterLibraryScope，否则写的是「当前挂载库」——
  // 这里恰好是同一个，但显式进作用域能让意图清楚：这行属于库 1。
  const { enterLibraryScope } = await import('../core/libraryRuntime.js')
  enterLibraryScope({
    libraryId: 1,
    root: lib.library_root,
    cacheDir,
    dbPath: path.join(cacheDir, 'library.db'),
    cookieDir: lib.cookie_dir,
  })
  const db = getDb()
  db.exec(`CREATE TABLE IF NOT EXISTS probe (v TEXT)`)
  db.prepare(`DELETE FROM probe`).run()
  db.prepare(`INSERT INTO probe (v) VALUES ('主人库里的照片')`).run()

  return {
    app: await buildApp(),
    ownerToken: issueSession(owner.id, 'test').token,
    lonerToken: issueSession(loner.id, 'test').token,
    done: () => {
      closeMetaDb()
      config.metaDbPath = original
      try {
        fs.rmSync(tmp, { recursive: true, force: true })
      } catch {
        // Windows 偶发占用
      }
    },
  }
}

test('零库账号读内容：409 NO_LIBRARY_SCOPE，不回退到别人的挂载库', async () => {
  const h = await setup()
  try {
    const res = await h.app.inject({
      method: 'GET',
      url: '/api/assets',
      remoteAddress: '192.168.1.23',
      cookies: { plib_sid: h.lonerToken },
    })
    assert.equal(res.statusCode, 409)
    const body = res.json() as { code: string; error: string }
    assert.equal(body.code, 'NO_LIBRARY_SCOPE')
    assert.match(body.error, /还没有照片库/)
    // 关键断言：响应里不能出现别人库的内容（改成 200 但带 dbMarker 也不行）
    assert.equal(res.body.includes('主人库里的照片'), false)
  } finally {
    await h.app.close()
    h.done()
  }
})

test('零库账号读统计：200 + 零值，不泄漏别人库的计数与同步日志', async () => {
  const h = await setup()
  try {
    const res = await h.app.inject({
      method: 'GET',
      url: '/api/stats',
      remoteAddress: '192.168.1.23',
      cookies: { plib_sid: h.lonerToken },
    })
    assert.equal(res.statusCode, 200)
    const stats = res.json() as {
      assets: number
      library: unknown
      sync: { log: string[] }
      import: { failures: unknown[] }
    }
    // 挂载库那一行标记不影响 assets 计数，但真实库里会：只要读了挂载库就会 > 0。
    // 这里断言 library:null 与计数为 0，等价于「没有读任何库」。
    assert.equal(stats.assets, 0)
    assert.equal(stats.library, null)
    assert.deepEqual(stats.sync.log, [])
    assert.deepEqual(stats.import.failures, [])
    // 不是 409 是刻意的：前端启动就轮询它，409 会把任务 store 打成「后端离线」
  } finally {
    await h.app.close()
    h.done()
  }
})

test('有库的人不受影响：照旧 200，且读的是自己的库', async () => {
  const h = await setup()
  try {
    const res = await h.app.inject({
      method: 'GET',
      url: '/api/assets',
      remoteAddress: '192.168.1.23',
      cookies: { plib_sid: h.ownerToken },
    })
    assert.equal(res.statusCode, 200)
    assert.equal((res.json() as { dbMarker: string }).dbMarker, '主人库里的照片')

    const stats = await h.app.inject({
      method: 'GET',
      url: '/api/stats',
      remoteAddress: '192.168.1.23',
      cookies: { plib_sid: h.ownerToken },
    })
    assert.equal(stats.statusCode, 200)
    // 有作用域时走正常分支，library 字段应指向自己的库（这是与零库分支的对照）
    assert.equal((stats.json() as { library: { id: number } }).library.id, 1)
  } finally {
    await h.app.close()
    h.done()
  }
})
