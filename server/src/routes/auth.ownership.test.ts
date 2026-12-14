/**
 * iCloud 认证的归属校验（S3 补的护栏）
 *
 * 背景：`POST /api/auth` 的库来自 **body.libraryId** 而不是 URL，所以它被
 * `http/library-scope.ts` 的 `exemptWriteAction` 从写权限钩子里豁免了。
 * 豁免的理由写着「由 routes/auth.ts 自己核对归属」——**但代码里从来没有这句核对**。
 *
 * 后果不是理论风险。任何一个已登录用户（包括普通用户 ischen）：
 *
 *   POST /api/auth { libraryId: 1, username: '自己的@邮箱' }
 *
 * 就能
 *   ① 把别人的库 account 改成自己的 Apple ID（`updateLibraryAuth` 直接写 meta.db）
 *   ② 在别人的 cookie_dir 里落一份自己的 icloudpd 会话
 *   ③ 之后同步/云端对齐都拿这个会话跑在别人的库上
 *
 * 这是「改别人的数据」，比读别人的照片更严重——读还只是看，写会留下状态。
 *
 * 这里只测**被拒绝**的那部分：认证一旦真的启动会 spawn icloudpd 并监听 8080，
 * 在单测里既慢又不可靠。拒绝分支不碰任何进程，正是要钉住的那一段。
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
import { registerAuthRoutes } from './auth.js'

const REMOTE = '192.168.1.77'

interface Harness {
  app: ReturnType<typeof Fastify>
  /** 超管 owner，名下有库 1 */
  superToken: string
  /** 普通用户 ischen，名下有库 2 */
  memberToken: string
  done: () => void
}

async function setup(): Promise<Harness> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'authown-'))
  const original = config.metaDbPath
  closeMetaDb()
  resetCountCache()
  config.metaDbPath = path.join(tmp, 'meta.db')

  const owner = bootstrapSuper().superUser
  setPassword(owner.id, 'owner-a1b2-c3')
  const member = createUser({ username: 'ischen', password: 'member-x9y8-z7' })

  // 两个库：1 归超管，2 归普通用户。两个账号都各自持有一条会话。
  const now = new Date().toISOString()
  for (const [id, ownerId, name] of [
    [1, owner.id, '超管的库'],
    [2, member.id, 'ischen的库'],
  ] as const) {
    const cacheDir = path.join(tmp, `lib${id}`)
    fs.mkdirSync(path.join(cacheDir, 'cookies'), { recursive: true })
    getMetaDb()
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
        ownerId,
      )
  }

  const app = Fastify({ logger: false })
  registerValidation(app)
  await registerSession(app)
  await registerLibraryScope(app)
  await registerAuthRoutes(app)
  await app.ready()

  return {
    app,
    superToken: issueSession(owner.id, 'test').token,
    memberToken: issueSession(member.id, 'test').token,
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

test('普通用户不能为别人的库关联 iCloud：403 且库里没有任何写入', async () => {
  const h = await setup()
  try {
    const before = getMetaDb().prepare(`SELECT account, auth_status FROM libraries WHERE id = 1`).get() as {
      account: string | null
      auth_status: string
    }

    const res = await h.app.inject({
      method: 'POST',
      url: '/api/auth',
      remoteAddress: REMOTE,
      cookies: { plib_sid: h.memberToken },
      payload: { libraryId: 1, username: 'ischen@example.com' },
    })

    assert.equal(res.statusCode, 403, `应为 403，实际：${res.statusCode} ${res.body}`)
    const body = res.json() as { code: string; error: string }
    assert.equal(body.code, 'LIBRARY_MANAGED_ONLY')
    assert.match(body.error, /不属于你/)

    // 关键断言：库行**一个字段都没变**。若校验放在 updateLibraryAuth 之后，
    // 状态码可能仍是 403，但 account 已经被改掉了——那是最坏的一种「拦了个寂寞」。
    const after = getMetaDb().prepare(`SELECT account, auth_status FROM libraries WHERE id = 1`).get() as {
      account: string | null
      auth_status: string
    }
    assert.deepEqual(after, before, '拒绝必须发生在写库之前')
  } finally {
    await h.app.close()
    h.done()
  }
})

test('超管对别人的库同样被拒：managed 的权限止于元信息，认证算写', async () => {
  const h = await setup()
  try {
    const res = await h.app.inject({
      method: 'POST',
      url: '/api/auth',
      remoteAddress: REMOTE,
      cookies: { plib_sid: h.superToken },
      payload: { libraryId: 2, username: 'owner@example.com' },
    })
    assert.equal(res.statusCode, 403)
    assert.equal((res.json() as { code: string }).code, 'LIBRARY_MANAGED_ONLY')

    // 库 2 的 account 仍是空的
    const row = getMetaDb().prepare(`SELECT account FROM libraries WHERE id = 2`).get() as {
      account: string | null
    }
    assert.equal(row.account, null)
  } finally {
    await h.app.close()
    h.done()
  }
})

test('自己的库不会被归属校验误伤（进到下一步而不是 403）', async () => {
  const h = await setup()
  try {
    /**
     * 断言只看「不是归属 403」——其余结果（认证启动成功、或因为本机没 icloudpd 回 500）
     * 都算过了归属这一关。这条用例要钉的是「校验别误伤自己人」，不是认证能不能跑通。
     */
    const res = await h.app.inject({
      method: 'POST',
      url: '/api/auth',
      remoteAddress: REMOTE,
      cookies: { plib_sid: h.memberToken },
      payload: { libraryId: 2, username: 'ischen-own@example.com' },
    })
    try {
      assert.notEqual(res.statusCode, 403, '自己的库不该被归属校验拦下')
      assert.notEqual((res.json() as { code?: string }).code, 'LIBRARY_MANAGED_ONLY')
    } finally {
      // 认证真起来了就收掉：不清理会让 icloudpd 占着 8080，影响后面所有文件
      await h.app
        .inject({
          method: 'POST',
          url: '/api/auth/cancel',
          remoteAddress: REMOTE,
          cookies: { plib_sid: h.memberToken },
        })
        .catch(() => undefined)
    }
  } finally {
    await h.app.close()
    h.done()
  }
})

test('认证进行中：别人既看不到进度，也不能投输入/取消', async () => {
  const h = await setup()
  try {
    // 让 ischen 在自己的库 2 上起一个认证会话（随后立刻取消，见 finally）
    await h.app.inject({
      method: 'POST',
      url: '/api/auth',
      remoteAddress: REMOTE,
      cookies: { plib_sid: h.memberToken },
      payload: { libraryId: 2, username: 'ischen-own@example.com' },
    })

    // 超管来问进度：拿到 null，而不是别人的 stage/message（message 会带 icloudpd 原始输出）
    const status = await h.app.inject({
      method: 'GET',
      url: '/api/auth',
      remoteAddress: REMOTE,
      cookies: { plib_sid: h.superToken },
    })
    assert.equal(status.statusCode, 200)
    assert.equal((status.json() as { auth: unknown }).auth, null, '别人的认证会话对你不存在')

    // 超管来投验证码：403（认证是全局单例，不判归属等于谁都能往别人的会话里灌输入）
    const input = await h.app.inject({
      method: 'POST',
      url: '/api/auth/input',
      remoteAddress: REMOTE,
      cookies: { plib_sid: h.superToken },
      payload: { value: '123456' },
    })
    assert.equal(input.statusCode, 403)
    assert.equal((input.json() as { code: string }).code, 'LIBRARY_MANAGED_ONLY')

    // 超管来取消：403（否则是个纯骚扰面——一条 curl 就能打断别人的认证）
    const cancel = await h.app.inject({
      method: 'POST',
      url: '/api/auth/cancel',
      remoteAddress: REMOTE,
      cookies: { plib_sid: h.superToken },
    })
    assert.equal(cancel.statusCode, 403)

    // 本人取消照常成功
    const own = await h.app.inject({
      method: 'POST',
      url: '/api/auth/cancel',
      remoteAddress: REMOTE,
      cookies: { plib_sid: h.memberToken },
    })
    assert.equal(own.statusCode, 200)
  } finally {
    // 兜底收尾：用例中途失败时认证进程可能还在，别留到下一个文件
    await h.app
      .inject({
        method: 'POST',
        url: '/api/auth/cancel',
        remoteAddress: REMOTE,
        cookies: { plib_sid: h.memberToken },
      })
      .catch(() => undefined)
    await h.app.close()
    h.done()
  }
})
