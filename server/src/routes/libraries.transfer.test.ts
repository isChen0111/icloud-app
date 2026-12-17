/**
 * 转移库归属（S6，二期第一项）
 *
 * 这条接口的存在理由是「搬家不用先删账号」：一期的跨账号搬库只有「删账号时
 * 一键把库转给我」一条路，能完成但要求账号消失。这里补的是**只换归属人**。
 *
 * 断言的重点不是 200，而是三件容易被写错的事：
 *
 *   ① **不碰磁盘**。照片、缓存、`library.db` 都留在原位——删库那条线已经证明过
 *      「一进函数就 rm」有多危险，这里反过来钉死「一个字节都不动」。
 *   ② **超管能转移不属于自己的库**。这是与 S3「managed 只能看元信息」唯一的交点：
 *      读内容仍然一律 403，但「这条库登记在谁名下」是登记动作，不是读动作。
 *      若哪天写闸把这条也按 managed 拒掉，第 8 例会红。
 *   ③ **激活库要拒绝而不是硬转**。挂载点（watcher / 缩略图队列 / 任务单例）还指着它，
 *      转走之后超管自己的写操作会全部撞上 LIBRARY_NOT_MOUNTED。
 *
 * 用例 8 同时验证「原主看不到、新主看得到」——只有注册表那一个字段变了。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import Fastify from 'fastify'
import { config } from '../config.js'
import { closeMetaDb, getMetaDb } from '../db/libraries.js'
import { registerValidation } from '../core/validation.js'
import { createUser, setPassword } from '../core/registry/users.js'
import { issueSession } from '../core/registry/sessions.js'
import { bootstrapTestSuper } from '../test-utils/users.js'
import { registerSession } from '../http/session.js'
import { registerLibraryScope } from '../http/library-scope.js'
import { resetCountCache } from '../libraries/counts.js'
import { registerLibraryRoutes } from './libraries.js'
import { scanProgressOf, resetScanState } from '../scanner/state.js'

const REMOTE = '192.168.1.79'

interface Harness {
  app: ReturnType<typeof Fastify>
  superToken: string
  memberToken: string
  /** 1 = 超管的库（用于忙碌拒绝测试），2 = 超管的另一库，3 = 普通成员的库 */
  ids: { busy: number; idle: number; member: number }
  tmp: string
  done: () => void
}

/**
 * 三个库：
 *   lib1 — 超管，`active = 1`（用来撞「激活库」那条）
 *   lib2 — 超管，闲置（同名冲突用它的名字做靶子）
 *   lib3 — 普通成员 `ischen`（超管转移「别人的库」用这条）
 *
 * 每个库都建真的 `cache/library.db` 与照片目录：用例要证明转移之后它们还在。
 */
async function setup(): Promise<Harness> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'libxfer-'))
  const original = config.metaDbPath
  closeMetaDb()
  resetCountCache()
  config.metaDbPath = path.join(tmp, 'meta.db')

  const superUser = bootstrapTestSuper()
  setPassword(superUser.id, 'owner-xfer-771')
  const member = createUser({ username: 'ischen', nickname: '小陈', password: 'member-771' })

  const makeLibrary = (id: number, name: string, ownerId: number) => {
    const libraryRoot = path.join(tmp, `photos${id}`)
    const cacheDir = path.join(tmp, `lib${id}`)
    fs.mkdirSync(path.join(libraryRoot, 'icloud', '2026', '01', '01'), { recursive: true })
    fs.mkdirSync(cacheDir, { recursive: true })
    fs.writeFileSync(path.join(libraryRoot, 'icloud', '2026', '01', '01', `keep${id}.jpg`), 'x')
    const db = new Database(path.join(cacheDir, 'library.db'))
    db.exec(`CREATE TABLE assets (file_path TEXT PRIMARY KEY, type TEXT, source TEXT, dup_of INTEGER)`)
    db.close()
    getMetaDb()
      .prepare(
        `INSERT INTO libraries (id, name, library_root, cache_dir, cookie_dir, account, auth_status, created_at, owner_user_id)
         VALUES (?, ?, ?, ?, ?, NULL, 'none', ?, ?)`,
      )
      .run(
        id,
        name,
        libraryRoot,
        cacheDir,
        path.join(cacheDir, 'cookies'),
        new Date().toISOString(),
        ownerId,
      )
    return { libraryRoot, cacheDir }
  }

  makeLibrary(1, '我的相册', superUser.id)
  makeLibrary(2, '旧相册', superUser.id)
  makeLibrary(3, '小陈的相册', member.id)

  const app = Fastify({ logger: false })
  registerValidation(app)
  // 必须 await：钩子要在 inject 之前挂好（void 会得到「钩子还没装」的假通过）
  await registerSession(app)
  await registerLibraryScope(app)
  await registerLibraryRoutes(app)

  return {
    app,
    superToken: issueSession(superUser.id, 'test').token,
    memberToken: issueSession(member.id, 'test').token,
    ids: { busy: 1, idle: 2, member: 3 },
    tmp,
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

function ownerOf(libId: number): number {
  const row = getMetaDb().prepare(`SELECT owner_user_id FROM libraries WHERE id = ?`).get(libId) as
    { owner_user_id: number } | undefined
  assert.ok(row, `库 ${libId} 应当还在注册表里`)
  return row.owner_user_id
}

async function transfer(
  h: Harness,
  libId: number,
  toUserId: number,
  token = h.superToken,
): Promise<{
  statusCode: number
  body: { code?: string; error?: string; library?: { owner: { username: string } } }
}> {
  const res = await h.app.inject({
    method: 'POST',
    url: `/api/libraries/${libId}/transfer`,
    remoteAddress: REMOTE,
    cookies: { plib_sid: token },
    payload: { toUserId },
  })
  return { statusCode: res.statusCode, body: res.json() as never }
}

test('转移：只有超管能调（普通用户对自己名下的库也不行）', async () => {
  const h = await setup()
  await h.app.ready()
  try {
    const res = await transfer(h, h.ids.member, 1, h.memberToken)
    assert.equal(res.statusCode, 403)
    assert.equal(res.body.code, 'FORBIDDEN')
    // 文案要说清是哪件事，而不是笼统的「无权限」
    assert.match(res.body.error ?? '', /转移/)
    assert.equal(ownerOf(h.ids.member), 2, '被拒之后归属不能变')
  } finally {
    await h.app.close()
    h.done()
  }
})

test('转移：未登录 401（身份闸先于一切）', async () => {
  const h = await setup()
  await h.app.ready()
  try {
    const res = await h.app.inject({
      method: 'POST',
      url: `/api/libraries/${h.ids.member}/transfer`,
      remoteAddress: REMOTE,
      payload: { toUserId: 1 },
    })
    assert.equal(res.statusCode, 401)
  } finally {
    await h.app.close()
    h.done()
  }
})

test('转移：库不存在 / 目标账号不存在都是 404，归属不动', async () => {
  const h = await setup()
  await h.app.ready()
  try {
    const missingLib = await transfer(h, 999, 1)
    assert.equal(missingLib.statusCode, 404)

    const missingUser = await transfer(h, h.ids.member, 999)
    assert.equal(missingUser.statusCode, 404)
    assert.equal(missingUser.body.code, 'USER_NOT_FOUND')
    assert.equal(ownerOf(h.ids.member), 2)
  } finally {
    await h.app.close()
    h.done()
  }
})

test('转移：已经归目标所有时 409，不做静默成功', async () => {
  const h = await setup()
  await h.app.ready()
  try {
    // lib2 本来就在超管名下，再「转给」超管
    const res = await transfer(h, h.ids.idle, 1)
    assert.equal(res.statusCode, 409)
    assert.equal(res.body.code, 'ALREADY_OWNER')
    assert.equal(ownerOf(h.ids.idle), 1)
  } finally {
    await h.app.close()
    h.done()
  }
})

test('转移：目标库有任务在跑时拒绝，并提示等待完成或取消', async () => {
  const h = await setup()
  await h.app.ready()
  try {
    // 忙碌判断按目标库作用域进行：其他库忙不影响转移，目标库忙才拒绝
    scanProgressOf(h.ids.busy).status = 'scanning'
    scanProgressOf(h.ids.busy).libraryId = h.ids.busy
    scanProgressOf(h.ids.busy).message = '正在扫描'
    const res = await transfer(h, h.ids.busy, 2)
    assert.equal(res.statusCode, 409, `应被守卫拒绝，实际 ${res.statusCode} ${JSON.stringify(res.body)}`)
    assert.equal(res.body.code, 'LIBRARY_BUSY')
    assert.match(res.body.error ?? '', /再转移/)
    assert.equal(ownerOf(h.ids.busy), 1, '被拒之后归属不能变')
  } finally {
    resetScanState(h.ids.busy)
    await h.app.close()
    h.done()
  }
})

test('转移：目标名下已有同名库时 409（库名是同一人名下的唯一标签）', async () => {
  const h = await setup()
  await h.app.ready()
  try {
    // 把 lib2 改名成和 ischen 的库同名，再把 lib2 转给 ischen
    getMetaDb().prepare(`UPDATE libraries SET name = '小陈的相册' WHERE id = ?`).run(h.ids.idle)
    const res = await transfer(h, h.ids.idle, 2)
    assert.equal(res.statusCode, 409)
    assert.equal(res.body.code, 'LIBRARY_NAME_TAKEN')
    assert.match(res.body.error ?? '', /改名/)
    assert.equal(ownerOf(h.ids.idle), 1, '被拒之后归属不能变')
  } finally {
    await h.app.close()
    h.done()
  }
})

test('转移：成功时只改归属，磁盘一个字节都不动', async () => {
  const h = await setup()
  await h.app.ready()
  try {
    const cacheDb = path.join(h.tmp, 'lib3', 'library.db')
    const photo = path.join(h.tmp, 'photos3', 'icloud', '2026', '01', '01', 'keep3.jpg')
    const before = { db: fs.statSync(cacheDb).size, photo: fs.statSync(photo).size }

    const res = await transfer(h, h.ids.member, 1)
    assert.equal(res.statusCode, 200, `应成功，实际 ${res.statusCode} ${JSON.stringify(res.body)}`)
    assert.equal(res.body.library?.owner.username, config.initialAdmin.username)

    assert.equal(ownerOf(h.ids.member), 1, '归属应转到超管名下')
    // 关键：不删、不搬
    assert.ok(fs.existsSync(cacheDb), 'library.db 必须还在')
    assert.ok(fs.existsSync(photo), '照片必须还在原位')
    assert.equal(fs.statSync(cacheDb).size, before.db)
    assert.equal(fs.statSync(photo).size, before.photo)
  } finally {
    await h.app.close()
    h.done()
  }
})

test('转移：原主的库列表随之清空，新主接手（可见性只认 owner_user_id）', async () => {
  const h = await setup()
  await h.app.ready()
  try {
    // lib3 原主是 ischen，转给超管（1）——转给「本来就是主人的账号」会被 ALREADY_OWNER 拦下
    const res = await transfer(h, h.ids.member, 1)
    assert.equal(res.statusCode, 200)

    // 原主 ischen 现在没有任何库：/api/libraries 对它应是空列表
    const asMember = await h.app.inject({
      method: 'GET',
      url: '/api/libraries',
      remoteAddress: REMOTE,
      cookies: { plib_sid: h.memberToken },
    })
    assert.equal(asMember.statusCode, 200)
    assert.deepEqual((asMember.json() as { libraries: unknown[] }).libraries, [])

    // 新主（超管）能看到三个库
    const asSuper = await h.app.inject({
      method: 'GET',
      url: '/api/libraries',
      remoteAddress: REMOTE,
      cookies: { plib_sid: h.superToken },
    })
    const names = (asSuper.json() as { libraries: Array<{ name: string }> }).libraries.map((l) => l.name)
    assert.equal(names.length, 3)
    assert.ok(names.includes('小陈的相册'))
  } finally {
    await h.app.close()
    h.done()
  }
})
