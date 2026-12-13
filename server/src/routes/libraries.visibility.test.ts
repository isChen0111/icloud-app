/**
 * 库列表的可见性（阶段 4-C 顺带修掉的越权口子）
 *
 * 改造前 `GET /api/libraries` 直接返回全部库：单用户时代没错，加了账号体系后就是——
 * 局域网里一台**未登录**的设备，`curl http://主机:8899/api/libraries` 即可拿到
 * 所有库名、照片数与三个本地路径（libraryRoot / cacheDir / cookieDir）。
 *
 * 作用域钩子只覆盖「针对单个库的读写」，列表这种「把多个库聚合起来」的接口不在它的
 * 判断范围内，必须自己按 `library_members` 过滤。这个文件锁的就是这一条。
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
import { bootstrapOwner } from '../core/registry/bootstrap.js'
import { addMember } from '../core/registry/members.js'
import { createUser } from '../core/registry/users.js'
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
 * 库 1、2 归 owner，库 3 归 guest；guest 只是库 2 的**只读成员**。
 *
 * 这正好造出三种可见性：自己的（3）、别人的但共享给我的（2）、别人的且没共享的（1）。
 * 注意超管（owner）在库 3 上既不是成员也不是归属人，所以**列表里也看不到库 3**——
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

  const owner = bootstrapOwner().owner
  const guest = createUser({ username: '家人', role: 'member' })
  seed(tmp, owner.id, guest.id)
  addMember(1, owner.id, 'owner')
  addMember(2, owner.id, 'owner')
  addMember(3, guest.id, 'owner')
  // 把库 2 共享给 guest：列表里应出现，但 cookieDir 必须打码
  addMember(2, guest.id, 'member')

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

test('成员看到自己的库 + 共享给他的库，但看不到没共享的', async () => {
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
    // 2 = 共享给他的，3 = 他自己建的；1 既没共享也没归属，绝不能出现
    assert.deepEqual(libraries.map((l) => l.id).sort(), [2, 3])
  } finally {
    await h.app.close()
    h.done()
  }
})

test('共享来的库 cookieDir 打码，自己的原样；超管只看得到自己的两个库', async () => {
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
    const shared = guestLibs.find((l) => l.id === 2)!
    const own = guestLibs.find((l) => l.id === 3)!
    assert.equal(shared.ownedByMe, false)
    assert.equal(shared.cookieDir, null, '共享成员的页面不需要（也不该拿到）别人的 iCloud 凭据目录')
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
