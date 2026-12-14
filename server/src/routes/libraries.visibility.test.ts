/**
 * 库列表的可见性（阶段 4-C 顺带修掉的越权口子）
 *
 * 改造前 `GET /api/libraries` 直接返回全部库：单用户时代没错，加了账号体系后就是——
 * 局域网里一台**未登录**的设备，`curl http://主机:8899/api/libraries` 即可拿到
 * 所有库名、照片数与三个本地路径（libraryRoot / cacheDir / cookieDir）。
 *
 * 作用域钩子只覆盖「针对单个库的读写」，列表这种「把多个库聚合起来」的接口不在它的
 * 判断范围内，必须自己按 `owner_user_id` 过滤。这个文件锁的就是这一条。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Fastify from 'fastify'
import { config } from '../config.js'
import { closeMetaDb, getMetaDb } from '../db/libraries.js'
import { registerValidation } from '../core/validation.js'
import { bootstrapSuper } from '../core/registry/bootstrap.js'
import { createUser, setPassword } from '../core/registry/users.js'
import { issueSession } from '../core/registry/sessions.js'
import { registerSession } from '../http/session.js'
import { registerLibraryScope } from '../http/library-scope.js'
import { resetCountCache } from '../libraries/counts.js'
import { registerLibraryRoutes } from './libraries.js'

const REMOTE = '192.168.1.77'

interface Harness {
  app: ReturnType<typeof Fastify>
  ownerToken: string
  guestToken: string
  done: () => void
}

/**
 * 库 1、2 归 owner，库 3 归 guest。三种可见性正好各一例：自己的（3）、
 * 别人的（1、2）——没有「共享给我」这一档了，别人的就是看不见、也不存在。
 * 超管（owner）在库 3 上不是归属人，所以**列表里也看不到库 3**：
 * 本轮的口径是「超管通过管理台看聚合，不代进别人的库」（§4.8 的克制）。
 * 真正实现「代管进入」需要二次确认 UI，留待后续，见文档的偏差记录。
 */
function seed(tmp: string, ownerUserId: number, guestUserId: number): void {
  const meta = getMetaDb()
  const now = new Date().toISOString()
  const rows: Array<[number, string, number]> = [
    [1, '主人的库A', ownerUserId],
    [2, '主人的库B', ownerUserId],
    [3, '家人的库', guestUserId],
  ]
  for (const [id, name, owner] of rows) {
    const cacheDir = path.join(tmp, `cache${id}`)
    fs.mkdirSync(path.join(cacheDir, 'cookies'), { recursive: true })
    meta
      .prepare(
        `INSERT INTO libraries (id, name, library_root, cache_dir, cookie_dir, account, auth_status, created_at, active, owner_user_id)
         VALUES (?, ?, ?, ?, ?, NULL, 'none', ?, ?, ?)`,
      )
      .run(
        id,
        name,
        path.join(tmp, `photos${id}`),
        cacheDir,
        path.join(cacheDir, 'cookies'),
        now,
        id === 1 ? 1 : 0,
        owner,
      )
  }
}

async function setup(): Promise<Harness> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'liblist-'))
  const original = config.metaDbPath
  closeMetaDb()
  resetCountCache()
  config.metaDbPath = path.join(tmp, 'meta.db')

  const owner = bootstrapSuper().superUser
  // 固定一个写死的口令，不依赖 .env 的初始密码（这个文件测的是可见性，不是登录）
  setPassword(owner.id, 'owner-pass-123')
  const guest = createUser({ username: 'jiaren', password: 'test-pass', nickname: '家人' })
  seed(tmp, owner.id, guest.id)

  const app = Fastify({ logger: false })
  registerValidation(app)
  await registerSession(app)
  await registerLibraryScope(app)
  await registerLibraryRoutes(app)
  await app.ready()

  return {
    app,
    ownerToken: issueSession(owner.id, 'test').token,
    guestToken: issueSession(guest.id, 'test').token,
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

test('未登录的远程设备：GET /api/libraries 回 401，不泄露任何库', async () => {
  const h = await setup()
  try {
    const res = await h.app.inject({ method: 'GET', url: '/api/libraries', remoteAddress: REMOTE })
    assert.equal(res.statusCode, 401)
    assert.equal((res.json() as { error: string }).error, '请先登录')
  } finally {
    await h.app.close()
    h.done()
  }
})

test('每人只看到自己的库：别人名下的库不会出现在列表里', async () => {
  const h = await setup()
  try {
    const res = await h.app.inject({
      method: 'GET',
      url: '/api/libraries',
      remoteAddress: REMOTE,
      cookies: { plib_sid: h.guestToken },
    })
    assert.equal(res.statusCode, 200)
    const { libraries } = res.json() as { libraries: Array<{ id: number; name: string }> }
    // 3 = 他自己建的；1、2 都归主人。没有「共享」这一档，看不见就是不存在。
    assert.deepEqual(
      libraries.map((l) => l.id),
      [3],
    )
  } finally {
    await h.app.close()
    h.done()
  }
})

test('自己的库 cookieDir 原样；超管也不代进别人的库', async () => {
  const h = await setup()
  try {
    const guestRes = await h.app.inject({
      method: 'GET',
      url: '/api/libraries',
      remoteAddress: REMOTE,
      cookies: { plib_sid: h.guestToken },
    })
    const guestLibs = (
      guestRes.json() as {
        libraries: Array<{ id: number; cookieDir: string | null; ownedByMe: boolean }>
      }
    ).libraries
    assert.deepEqual(
      guestLibs.map((l) => l.id),
      [3],
    )
    const own = guestLibs[0]!
    assert.equal(own.ownedByMe, true)
    assert.ok(typeof own.cookieDir === 'string' && own.cookieDir.length > 0)

    const ownerRes = await h.app.inject({
      method: 'GET',
      url: '/api/libraries',
      remoteAddress: REMOTE,
      cookies: { plib_sid: h.ownerToken },
    })
    const ownerLibs = (ownerRes.json() as { libraries: Array<{ id: number }> }).libraries
    assert.deepEqual(
      ownerLibs.map((l) => l.id).sort(),
      [1, 2],
      '超管不代进别人的库；库 3 只在管理台聚合视图里可见',
    )
  } finally {
    await h.app.close()
    h.done()
  }
})
