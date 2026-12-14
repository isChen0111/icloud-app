/**
 * 删账号与「一键转库」（S4，2026-12-14）
 *
 * 这个文件盯的是**一批会留下孤儿数据的分支**，不是「接口能不能返回 200」：
 *
 *   ① 删除失败时必须**什么都没变**——账号还在、库还在原主名下、会话还能用。
 *      只断言 409 是不够的：真正的错误是「回了 409 但库已经转走了」。
 *   ② 转库只改 `owner_user_id`，**磁盘一个字节都不动**。所以断言要看照片文件
 *      还在不在原位，而不是只看库列表。
 *   ③ 有库时的拒绝不能只说「不行」，还要回**具体是哪几个库**——前端弹窗要列出来。
 *   ④ 超管与自己的保护是两个独立判断，各断言一次：
 *      只有超管那条成立时，把「删自己」写成注释才不会被一次通过掩盖掉。
 *
 * 为什么库行要真的建目录：`transferLibraries` 不碰磁盘是**设计要点**，
 * 若哪天有人顺手在里面加了 `fsp.rename`，只有「文件还在原位」这类断言能发现。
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
import { issueSession, resolveSession } from '../core/registry/sessions.js'
import { registerSession } from '../http/session.js'
import { registerLibraryScope } from '../http/library-scope.js'
import { resetCountCache } from '../libraries/counts.js'
import { registerUserRoutes } from './users.js'

const REMOTE = '192.168.1.79'

interface Harness {
  app: ReturnType<typeof Fastify>
  superToken: string
  superId: number
  memberId: number
  done: () => void
}

/**
 * 造一个「超管 + 一个成员」的注册表。
 *
 * `libraryNames` 会以成员名义建库，并按 `lib<id>` 规则在临时目录里真的建出照片根，
 * 里面放一张照片——用来证明转库不动磁盘。
 */
function setup(libraryNames: string[] = []): Harness & { roots: string[] } {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'userdel-'))
  const original = config.metaDbPath
  closeMetaDb()
  resetCountCache()
  config.metaDbPath = path.join(tmp, 'meta.db')

  const owner = bootstrapSuper().superUser
  setPassword(owner.id, 'owner-del7-291')
  const member = createUser({
    username: 'ischen',
    nickname: '成员',
    password: 'member-del7-291',
  })

  const roots: string[] = []
  libraryNames.forEach((name, i) => {
    const id = i + 1
    const libraryRoot = path.join(tmp, `lib${id}`)
    const cacheDir = path.join(tmp, `cache${id}`)
    fs.mkdirSync(path.join(libraryRoot, 'icloud', '2026', '01', '01'), { recursive: true })
    fs.mkdirSync(path.join(cacheDir, 'cookies'), { recursive: true })
    // 照片本尊：转库之后必须还在这个位置
    fs.writeFileSync(path.join(libraryRoot, 'icloud', '2026', '01', '01', `p${id}.jpg`), 'x')
    roots.push(libraryRoot)

    getMetaDb()
      .prepare(
        `INSERT INTO libraries (id, name, library_root, cache_dir, cookie_dir, account, auth_status, created_at, active, owner_user_id)
         VALUES (?, ?, ?, ?, ?, NULL, 'none', ?, 0, ?)`,
      )
      .run(
        id,
        name,
        libraryRoot,
        cacheDir,
        path.join(cacheDir, 'cookies'),
        new Date().toISOString(),
        member.id,
      )
  })

  const app = Fastify({ logger: false })
  registerValidation(app)
  return {
    app,
    superToken: issueSession(owner.id, 'test').token,
    superId: owner.id,
    memberId: member.id,
    roots,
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

async function ready(h: Harness): Promise<void> {
  // await：两个 onRequest 钩子要在 inject 之前挂上（否则请求先到、钩子没装）
  await registerSession(h.app)
  await registerLibraryScope(h.app)
  await registerUserRoutes(h.app)
  await h.app.ready()
}

/** 当前库里某人的库数（直接查表，不经接口——避免「接口和断言用同一个错」） */
function libsOf(userId: number): Array<{ id: number; name: string }> {
  return getMetaDb()
    .prepare(`SELECT id, name FROM libraries WHERE owner_user_id = ? ORDER BY id`)
    .all(userId) as Array<{ id: number; name: string }>
}

test('删账号：名下有库且没确认转库 → 409，且库与账号都原样', async () => {
  const h = setup(['家庭照片', '旅行'])
  await ready(h)
  try {
    const res = await h.app.inject({
      method: 'DELETE',
      url: `/api/users/${h.memberId}`,
      remoteAddress: REMOTE,
      cookies: { plib_sid: h.superToken },
    })

    assert.equal(res.statusCode, 409)
    const body = res.json() as {
      code?: string
      error: string
      details?: { libraryCount: number; libraries: Array<{ id: number; name: string }> }
    }
    assert.equal(body.code, 'USER_HAS_LIBRARIES')
    // 文案与明细都要能直接放进弹窗：用户得知道会动到哪几个库
    assert.match(body.error, /2 个/)
    assert.deepEqual(
      body.details?.libraries.map((l) => l.name),
      ['家庭照片', '旅行'],
    )

    // 最关键：拒绝之后什么都没变
    assert.equal(libsOf(h.memberId).length, 2, '库必须还在原主名下')
    assert.ok(getMetaDb().prepare(`SELECT id FROM users WHERE id = ?`).get(h.memberId), '账号不能被删')
    assert.ok(fs.existsSync(path.join(h.roots[0]!, 'icloud', '2026', '01', '01', 'p1.jpg')))
  } finally {
    await h.app.close()
    h.done()
  }
})

test('删账号：确认 transferLibraries 后，库转到超管名下且磁盘不动，账号与会话消失', async () => {
  const h = setup(['家庭照片', '旅行'])
  await ready(h)
  try {
    const memberToken = issueSession(h.memberId, 'test').token
    assert.ok(resolveSession(memberToken), '前提：成员有一份有效会话')

    const res = await h.app.inject({
      method: 'DELETE',
      url: `/api/users/${h.memberId}`,
      remoteAddress: REMOTE,
      cookies: { plib_sid: h.superToken },
      payload: { transferLibraries: true },
    })

    assert.equal(res.statusCode, 200, `实际 ${res.statusCode} ${res.body}`)
    const body = res.json() as { deleted: string; transferred: Array<{ id: number; name: string }> }
    assert.equal(body.deleted, 'ischen')
    assert.deepEqual(
      body.transferred.map((l) => l.name),
      ['家庭照片', '旅行'],
    )

    // 库归了超管，成员名下清零
    assert.equal(libsOf(h.memberId).length, 0)
    assert.deepEqual(
      libsOf(h.superId).map((l) => l.name),
      ['家庭照片', '旅行'],
    )
    // 只是改了一行归属：照片仍在原位（这条能抓住「顺手 rename 一下」的改动）
    assert.ok(fs.existsSync(path.join(h.roots[0]!, 'icloud', '2026', '01', '01', 'p1.jpg')), '转库不许碰磁盘')
    // 账号被删，会话跟着失效（不能押在 ON DELETE CASCADE 上）
    assert.equal(getMetaDb().prepare(`SELECT id FROM users WHERE id = ?`).get(h.memberId), undefined)
    assert.equal(resolveSession(memberToken), null, '账号没了，旧 cookie 必须当场失效')
  } finally {
    await h.app.close()
    h.done()
  }
})

test('删账号：没库的账号直接删，不需要任何额外确认', async () => {
  const h = setup([])
  await ready(h)
  try {
    const res = await h.app.inject({
      method: 'DELETE',
      url: `/api/users/${h.memberId}`,
      remoteAddress: REMOTE,
      cookies: { plib_sid: h.superToken },
    })
    assert.equal(res.statusCode, 200, `实际 ${res.statusCode} ${res.body}`)
    assert.deepEqual((res.json() as { transferred: unknown[] }).transferred, [])
  } finally {
    await h.app.close()
    h.done()
  }
})

test('删账号：超管不能被删（哪怕有转库确认）', async () => {
  const h = setup([])
  await ready(h)
  try {
    const res = await h.app.inject({
      method: 'DELETE',
      url: `/api/users/${h.superId}`,
      remoteAddress: REMOTE,
      cookies: { plib_sid: h.superToken },
      payload: { transferLibraries: true },
    })
    assert.equal(res.statusCode, 409)
    assert.equal((res.json() as { code?: string }).code, 'CANNOT_DELETE_SUPER')
    assert.ok(getMetaDb().prepare(`SELECT id FROM users WHERE id = ?`).get(h.superId))
  } finally {
    await h.app.close()
    h.done()
  }
})

test('删账号：转库撞名时 409 说清撞的是哪个库，且账号还在（可改名重试）', async () => {
  const h = setup(['家庭照片'])
  await ready(h)
  try {
    // 超管名下先有一个同名库 —— 转移会撞 (owner_user_id, name) 唯一索引
    getMetaDb()
      .prepare(
        `INSERT INTO libraries (id, name, library_root, cache_dir, cookie_dir, account, auth_status, created_at, active, owner_user_id)
         VALUES (99, '家庭照片', '/tmp/x99', '/tmp/c99', '/tmp/c99/cookies', NULL, 'none', ?, 0, ?)`,
      )
      .run(new Date().toISOString(), h.superId)

    const res = await h.app.inject({
      method: 'DELETE',
      url: `/api/users/${h.memberId}`,
      remoteAddress: REMOTE,
      cookies: { plib_sid: h.superToken },
      payload: { transferLibraries: true },
    })

    assert.equal(res.statusCode, 409)
    const body = res.json() as { error: string; code?: string }
    // 不能把 SQLITE_CONSTRAINT_UNIQUE 这种英文原样抛给用户
    assert.match(body.error, /家庭照片/)
    assert.doesNotMatch(body.error, /SQLITE|constraint/i)
    // 失败必须什么都没动：账号还在、库还在原主名下
    assert.ok(getMetaDb().prepare(`SELECT id FROM users WHERE id = ?`).get(h.memberId))
    assert.equal(libsOf(h.memberId).length, 1)
  } finally {
    await h.app.close()
    h.done()
  }
})

test('一键转库：目标是自己时拒绝（这是「删账号」的配套动作，不是搬库工具）', async () => {
  const h = setup([])
  await ready(h)
  try {
    const res = await h.app.inject({
      method: 'POST',
      url: `/api/users/${h.superId}/transfer-libraries`,
      remoteAddress: REMOTE,
      cookies: { plib_sid: h.superToken },
    })
    assert.equal(res.statusCode, 409)
    assert.equal((res.json() as { code?: string }).code, 'TRANSFER_TO_SELF')
  } finally {
    await h.app.close()
    h.done()
  }
})

test('一键转库：单独调用会把库转过来（不必先删账号）', async () => {
  const h = setup(['家庭照片'])
  await ready(h)
  try {
    const res = await h.app.inject({
      method: 'POST',
      url: `/api/users/${h.memberId}/transfer-libraries`,
      remoteAddress: REMOTE,
      cookies: { plib_sid: h.superToken },
    })
    assert.equal(res.statusCode, 200, `实际 ${res.statusCode} ${res.body}`)
    assert.equal(libsOf(h.memberId).length, 0)
    assert.equal(libsOf(h.superId).length, 1)
    // 账号还在（这个接口只管库）
    assert.ok(getMetaDb().prepare(`SELECT id FROM users WHERE id = ?`).get(h.memberId))
  } finally {
    await h.app.close()
    h.done()
  }
})

test('删账号：普通用户调这两个接口一律 403（权限在后端，不靠界面藏入口）', async () => {
  const h = setup([])
  await ready(h)
  try {
    const memberToken = issueSession(h.memberId, 'test').token
    for (const [method, url] of [
      ['DELETE', `/api/users/${h.memberId}`],
      ['POST', `/api/users/${h.memberId}/transfer-libraries`],
    ] as const) {
      const res = await h.app.inject({
        method,
        url,
        remoteAddress: REMOTE,
        cookies: { plib_sid: memberToken },
      })
      assert.equal(res.statusCode, 403, `${method} ${url} 应被拒`)
    }
    assert.ok(getMetaDb().prepare(`SELECT id FROM users WHERE id = ?`).get(h.memberId))
  } finally {
    await h.app.close()
    h.done()
  }
})

test('删账号：目标不存在时 404（与「没权限」分开，管理台里可以就地报错）', async () => {
  const h = setup([])
  await ready(h)
  try {
    const res = await h.app.inject({
      method: 'DELETE',
      url: '/api/users/99999',
      remoteAddress: REMOTE,
      cookies: { plib_sid: h.superToken },
    })
    assert.equal(res.statusCode, 404)
    assert.equal((res.json() as { code?: string }).code, 'USER_NOT_FOUND')
  } finally {
    await h.app.close()
    h.done()
  }
})
