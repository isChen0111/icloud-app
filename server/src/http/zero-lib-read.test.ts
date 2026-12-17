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
import { closeDb, getDb } from '../db/index.js'
import { closeMetaDb, getMetaDb } from '../db/libraries.js'
import { issueSession } from '../core/registry/sessions.js'
import { createUser } from '../core/registry/users.js'
import { bootstrapTestSuper } from '../test-utils/users.js'
import { applyLibrary, runWithLibrary } from '../core/libraryRuntime.js'
import { registerSession } from './session.js'
import { registerValidation } from '../core/validation.js'
import { registerLibraryScope } from './library-scope.js'
import { registerStatsRoutes } from '../routes/stats.js'
import { importState, resetImportState } from '../import/state.js'
import { scanProgress } from '../scanner/state.js'
import { resetSyncState, syncState } from '../icloudpd/state.js'

interface Harness {
  app: Awaited<ReturnType<typeof buildApp>>
  /** 有 1 个库（就是挂载库）的人 */
  ownerToken: string
  /** 另一个 owner，名下有库 2 */
  otherOwnerToken: string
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

  const owner = bootstrapTestSuper()
  const otherOwner = createUser({ username: 'otherowner', password: 'test-pass' })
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

  const otherCacheDir = path.join(tmp, 'lib2')
  const otherPaths = {
    libraryId: 2,
    root: path.join(tmp, 'photos2'),
    cacheDir: otherCacheDir,
    dbPath: path.join(otherCacheDir, 'library.db'),
    cookieDir: path.join(otherCacheDir, 'cookies'),
  }
  fs.mkdirSync(otherPaths.cookieDir, { recursive: true })
  getMetaDb()
    .prepare(
      `INSERT INTO libraries (id, name, library_root, cache_dir, cookie_dir, account, auth_status, created_at, active, owner_user_id)
       VALUES (2, '另一个人的库', ?, ?, ?, NULL, 'none', ?, 0, ?)`,
    )
    .run(otherPaths.root, otherPaths.cacheDir, otherPaths.cookieDir, new Date().toISOString(), otherOwner.id)
  runWithLibrary(otherPaths, () => getDb().prepare('SELECT 1').get())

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
    otherOwnerToken: issueSession(otherOwner.id, 'test').token,
    lonerToken: issueSession(loner.id, 'test').token,
    done: () => {
      closeDb()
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

test('有库用户不能通过 stats 读取其他 owner 的全局任务状态', async () => {
  const h = await setup()
  resetSyncState()
  resetImportState()
  scanProgress.status = 'idle'
  scanProgress.libraryId = 0
  scanProgress.source = 'idle'
  scanProgress.runId = 0
  scanProgress.totalFiles = 0
  scanProgress.scannedFiles = 0
  scanProgress.assetsFound = 0
  scanProgress.assetsAdded = 0
  scanProgress.assetsChanged = false
  scanProgress.livePairs = 0
  scanProgress.message = ''

  const privateLog = 'private-sync-log@example.test'
  const privateFailure = 'private-import-path/IMG_0001.HEIC'
  const privateScanMessage = 'private scan message'
  try {
    syncState.status = 'running'
    syncState.libraryId = 1
    syncState.message = privateLog
    syncState.log = [privateLog]

    importState.status = 'running'
    importState.libraryId = 1
    importState.phase = 'copying'
    importState.message = 'private import message'
    importState.failedCount = 1
    importState.failures = [{ relPath: privateFailure, reason: 'private import failure' }]

    scanProgress.status = 'scanning'
    scanProgress.libraryId = 1
    scanProgress.source = 'manual'
    scanProgress.message = privateScanMessage

    const other = await h.app.inject({
      method: 'GET',
      url: '/api/stats?lib=2',
      remoteAddress: '192.168.1.23',
      cookies: { plib_sid: h.otherOwnerToken },
    })
    assert.equal(other.statusCode, 200)
    const hidden = other.json() as {
      scan: { status: string; libraryId: number; message: string }
      sync: { status: string; libraryId: number; log: string[] }
      import: { status: string; libraryId: number; failures: Array<{ relPath: string }> }
      task: unknown
    }
    assert.deepEqual(hidden.scan, {
      status: 'idle',
      libraryId: 0,
      runId: 0,
      source: 'idle',
      totalFiles: 0,
      scannedFiles: 0,
      assetsFound: 0,
      assetsAdded: 0,
      assetsChanged: false,
      livePairs: 0,
      message: '',
    })
    assert.equal(hidden.sync.status, 'idle')
    assert.equal(hidden.sync.libraryId, 0)
    assert.deepEqual(hidden.sync.log, [])
    assert.equal(hidden.import.status, 'idle')
    assert.equal(hidden.import.libraryId, 0)
    assert.deepEqual(hidden.import.failures, [])
    assert.equal(hidden.task, null)
    assert.equal(
      [privateLog, privateFailure, privateScanMessage, 'private import message'].some((value) =>
        other.body.includes(value),
      ),
      false,
    )

    const owner = await h.app.inject({
      method: 'GET',
      url: '/api/stats?lib=1',
      remoteAddress: '192.168.1.23',
      cookies: { plib_sid: h.ownerToken },
    })
    assert.equal(owner.statusCode, 200)
    const visible = owner.json() as {
      scan: { status: string; libraryId: number; message: string }
      sync: { status: string; libraryId: number; log: string[] }
      import: { status: string; libraryId: number; failures: Array<{ relPath: string }> }
      task: { libraryId: number; message: string } | null
    }
    assert.equal(visible.scan.libraryId, 1)
    assert.equal(visible.scan.message, privateScanMessage)
    assert.equal(visible.sync.log[0], privateLog)
    assert.equal(visible.import.failures[0]?.relPath, privateFailure)
    assert.equal(visible.task?.libraryId, 1)
    assert.equal(visible.task?.message, 'private import message')
  } finally {
    resetSyncState()
    resetImportState()
    scanProgress.status = 'idle'
    scanProgress.libraryId = 0
    scanProgress.source = 'idle'
    scanProgress.runId = 0
    scanProgress.totalFiles = 0
    scanProgress.scannedFiles = 0
    scanProgress.assetsFound = 0
    scanProgress.assetsAdded = 0
    scanProgress.assetsChanged = false
    scanProgress.livePairs = 0
    scanProgress.message = ''
    await h.app.close()
    h.done()
  }
})
