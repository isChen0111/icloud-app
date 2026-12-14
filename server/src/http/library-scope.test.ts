/**
 * 库作用域与权限矩阵（阶段 3.5-B）
 *
 * 这一组用例守的是整个多用户功能唯一真正要命的东西：**两个请求不能看到同一个库**。
 * 越权与串台在这套代码里有三种典型形态，所以分三层测：
 *   ① 解析层：`?lib=` / 路径里的库 id / cookie 的优先级，以及「不是成员」要回 404
 *   ② 传导层：作用域解析后，handler 里的 `libraryPaths()` 与 `getDb()` 真的指向该库
 *   ③ 并发层：两个请求同时在飞（各自 await 睡着），谁也不会读到对方的库
 *
 * ③ 是重点。AsyncLocalStorage 的 enterWith 一旦失效，①② 全绿而线上串台——
 * 那是「测试通过、用户看到别人的照片」的经典错法。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Fastify from 'fastify'
import { config } from '../config.js'
import { getDb } from '../db/index.js'
import { closeMetaDb, getMetaDb } from '../db/libraries.js'
import { bootstrapSuper } from '../core/registry/bootstrap.js'
import { issueSession } from '../core/registry/sessions.js'
import { createUser } from '../core/registry/users.js'
import { enterLibraryScope, libraryPaths } from '../core/libraryRuntime.js'
import { registerSession } from './session.js'
import { registerAuditLog } from './audit.js'
import { listAudit } from '../core/audit.js'
import {
  canWrite,
  checkWrite,
  registerLibraryScope,
  resolveLibraryScope,
  type LibraryScope,
} from './library-scope.js'

interface Harness {
  app: Awaited<ReturnType<typeof buildApp>>
  ownerToken: string
  guestToken: string
  /** 库 1（owner）、库 2（owner + guest 只读成员） */
  tmp: string
  done: () => void
}

/** 两个临时库，各自 cache 里一个 library.db，db 内插一行标记用来证明「读的是哪个库」 */
function seedTwoLibraries(tmp: string, ownerUserId: number, guestUserId: number): void {
  const meta = getMetaDb()
  const now = new Date().toISOString()
  // 三个库：
  //   1 = 主人的激活库（挂载库）
  //   2 = 主人自己的、但没挂载的库（验 409「请先切换」）
  //   3 = 另一个人的库（验「看不见就是无权」）
  const plans: Array<{ id: number; ownerId: number; active: number }> = [
    { id: 1, ownerId: ownerUserId, active: 1 },
    { id: 2, ownerId: ownerUserId, active: 0 },
    { id: 3, ownerId: guestUserId, active: 0 },
  ]
  for (const p of plans) {
    const cacheDir = path.join(tmp, `lib${p.id}`)
    const cookieDir = path.join(cacheDir, 'cookies')
    fs.mkdirSync(cookieDir, { recursive: true })
    meta
      .prepare(
        `INSERT INTO libraries (id, name, library_root, cache_dir, cookie_dir, account, auth_status, created_at, active, owner_user_id)
         VALUES (?, ?, ?, ?, ?, NULL, 'none', ?, ?, ?)`,
      )
      .run(p.id, `库${p.id}`, path.join(tmp, `photos${p.id}`), cacheDir, cookieDir, now, p.active, p.ownerId)
  }
  // 每个库的 library.db 各写一行标记（getDb 首次访问会建表并跑迁移）
  const paths = (id: number) => ({
    libraryId: id,
    root: path.join(tmp, `photos${id}`),
    cacheDir: path.join(tmp, `lib${id}`),
    dbPath: path.join(tmp, `lib${id}`, 'library.db'),
    cookieDir: path.join(tmp, 'cookies'),
  })
  for (const id of [1, 2, 3]) {
    enterLibraryScope(paths(id))
    const db = getDb()
    db.exec(`CREATE TABLE IF NOT EXISTS probe (v TEXT)`)
    db.prepare(`DELETE FROM probe`).run()
    db.prepare(`INSERT INTO probe (v) VALUES (?)`).run(`lib${id}`)
  }
}

async function buildApp() {
  const app = Fastify({ logger: false })
  await registerSession(app)
  await registerLibraryScope(app)
  await registerAuditLog(app)

  // 探针：故意 await 一次，给并发用例制造交错窗口
  app.get('/probe', async (req) => {
    await new Promise((r) => setTimeout(r, 15))
    const probe = getDb().prepare(`SELECT v FROM probe LIMIT 1`).get() as { v: string } | undefined
    return {
      scopedId: libraryPaths().libraryId,
      dbMarker: probe?.v ?? null,
      role: req.libraryScope?.role ?? null,
    }
  })

  // 写操作探针：走 canWrite，回 403/409 与错误码
  app.post('/write', async (req, reply) => {
    const scope = req.libraryScope
    if (!scope) return reply.code(400).send({ error: 'no scope' })
    const verdict = canWrite(scope as LibraryScope, '删除照片')
    if (verdict.ok === false)
      return reply.code(verdict.status).send({ error: verdict.message, code: verdict.code })
    return { ok: true }
  })

  await app.ready()
  return app
}

function setup(): Harness {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'libscope-'))
  const original = config.metaDbPath
  closeMetaDb()
  config.metaDbPath = path.join(tmp, 'meta.db')

  const owner = bootstrapSuper().superUser
  const guest = createUser({ username: 'guest', password: 'test-pass' })
  seedTwoLibraries(tmp, owner.id, guest.id)

  const ownerToken = issueSession(owner.id, 'test').token
  const guestToken = issueSession(guest.id, 'test').token

  return {
    app: null as unknown as Harness['app'],
    ownerToken,
    guestToken,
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

/** 建 app 并补上 token（setup 里还开不了 app，要先把库造好） */
async function setupWithApp(): Promise<Harness> {
  const h = setup()
  h.app = await buildApp()
  return h
}

test('指定 ?lib=3：作用域、libraryPaths() 与 getDb() 三者一致落在自己的库', async () => {
  const h = await setupWithApp()
  try {
    const res = await h.app.inject({
      method: 'GET',
      url: '/probe?lib=3',
      remoteAddress: '192.168.1.23',
      cookies: { plib_sid: h.guestToken },
    })
    assert.equal(res.statusCode, 200)
    assert.deepEqual(res.json(), { scopedId: 3, dbMarker: 'lib3', role: 'owner' })
  } finally {
    await h.app.close()
    h.done()
  }
})

test('不是成员：?lib=1 对 guest 回 404（与「库不存在」同一句，不提供库 id 探测器）', async () => {
  const h = await setupWithApp()
  try {
    const res = await h.app.inject({
      method: 'GET',
      url: '/probe?lib=1',
      remoteAddress: '192.168.1.23',
      cookies: { plib_sid: h.guestToken },
    })
    assert.equal(res.statusCode, 404)
    assert.equal((res.json() as { code: string }).code, 'LIBRARY_NOT_FOUND')

    // 顺带：不存在的库 id 得到完全相同的响应，无法据此判断「存在但无权」
    const missing = await h.app.inject({
      method: 'GET',
      url: '/probe?lib=999',
      remoteAddress: '192.168.1.23',
      cookies: { plib_sid: h.guestToken },
    })
    assert.equal(missing.statusCode, 404)
    assert.deepEqual(missing.json(), res.json())
  } finally {
    await h.app.close()
    h.done()
  }
})

test('未指定库：落到该用户可见的激活库；可见库为空则视为「无库」而非报错', async () => {
  const h = await setupWithApp()
  try {
    // owner 可见两个库，active=1 → 库 1
    const asOwner = await h.app.inject({
      method: 'GET',
      url: '/probe',
      remoteAddress: '192.168.1.23',
      cookies: { plib_sid: h.ownerToken },
    })
    assert.deepEqual(asOwner.json(), { scopedId: 1, dbMarker: 'lib1', role: 'owner' })

    // guest 只有库 3，激活库 1 不可见 → 落到他可见的那个库
    const asGuest = await h.app.inject({
      method: 'GET',
      url: '/probe',
      remoteAddress: '192.168.1.23',
      cookies: { plib_sid: h.guestToken },
    })
    assert.deepEqual(asGuest.json(), { scopedId: 3, dbMarker: 'lib3', role: 'owner' })
  } finally {
    await h.app.close()
    h.done()
  }
})

test('并发隔离：两个请求同时在飞，各读各的库，不会读到对方的连接', async () => {
  const h = await setupWithApp()
  try {
    // 两个请求都 await 15ms，事件循环必然交错——若作用域是靠「模块当前库」实现的，
    // 后进入的那个会把 share 的全局状态改成库 2，前一个醒来就读到 lib2
    const [a, b] = await Promise.all([
      h.app.inject({
        method: 'GET',
        url: '/probe?lib=1',
        remoteAddress: '192.168.1.23',
        cookies: { plib_sid: h.ownerToken },
      }),
      h.app.inject({
        method: 'GET',
        url: '/probe?lib=3',
        remoteAddress: '192.168.1.23',
        cookies: { plib_sid: h.guestToken },
      }),
    ])
    assert.deepEqual(a.json(), { scopedId: 1, dbMarker: 'lib1', role: 'owner' })
    assert.deepEqual(b.json(), { scopedId: 3, dbMarker: 'lib3', role: 'owner' })
  } finally {
    await h.app.close()
    h.done()
  }
})

test('权限矩阵：别人的库一律 404，自己的库未挂载时写 409', async () => {
  const h = await setupWithApp()
  try {
    // guest 对库 1 没有任何关系 → 与「库不存在」同一句，不泄漏存在性。
    // 这是单 owner 模型的关键差别：没有「只读成员」这一档，看不见就是无权。
    const notMine = await h.app.inject({
      method: 'POST',
      url: '/write?lib=1',
      remoteAddress: '192.168.1.23',
      cookies: { plib_sid: h.guestToken },
    })
    assert.equal(notMine.statusCode, 404)
    assert.equal((notMine.json() as { code: string }).code, 'LIBRARY_NOT_FOUND')

    // owner 对库 2 有写权限，但库 2 不是后台挂载库（挂载的是 active=1 的库 1）→ 409
    const notMounted = await h.app.inject({
      method: 'POST',
      url: '/write?lib=2',
      remoteAddress: '192.168.1.23',
      cookies: { plib_sid: h.ownerToken },
    })
    assert.equal(notMounted.statusCode, 409)
    assert.equal((notMounted.json() as { code: string }).code, 'LIBRARY_NOT_MOUNTED')
  } finally {
    await h.app.close()
    h.done()
  }
})

test('解析纯函数：路径里的库 id 优先于 ?lib=（操作某库的路由不该被查询串带偏）', () => {
  // 这里只测优先级与拒绝分支，不建 app：resolveLibraryScope 的输入就是 request 的三个字段
  const make = (url: string, lib?: string) =>
    ({
      url,
      query: lib === undefined ? {} : { lib },
      cookies: {},
      currentUser: { id: 1, username: 'u', nickname: null, password_hash: null, is_super: 1 },
    }) as never

  const h = setup()
  try {
    const fromPath = resolveLibraryScope(make('/api/library/2/sync'))
    assert.equal(fromPath?.ok, true)
    assert.equal(fromPath?.ok === true ? fromPath.library.id : null, 2)

    const queryOnly = resolveLibraryScope(make('/api/assets', '2'))
    assert.equal(queryOnly?.ok === true ? queryOnly.library.id : null, 2)

    // 未登录且未指定 → 无库（不抛错，让首次引导窗口正常显示）
    const anon = resolveLibraryScope({
      url: '/api/assets',
      query: {},
      cookies: {},
      currentUser: null,
    } as never)
    assert.equal(anon, null)
  } finally {
    h.done()
  }
})

/**
 * 写操作规则表（checkWrite）。
 *
 * 这一组守的是「默认拒绝」：二十来条写路由不可能每条都在 handler 里记得判，
 * 所以规则表按路径前缀兜底。这里把三类最容易放宽的边界固定下来——
 * 切库与删未激活库必须放行（它们本来就作用在没挂载的库上），
 * 其余写操作在未挂载时一律 409，未知路径也按最严格处理。
 */
test('写操作规则：切库与改库放行，其余未挂载一律拒，未知路径默认拒', () => {
  const h = setup()
  try {
    const libRow = (id: number): never =>
      ({
        id,
        name: `库${id}`,
        library_root: `/tmp/photos${id}`,
        cache_dir: `/tmp/lib${id}`,
        cookie_dir: `/tmp/lib${id}/cookies`,
        account: null,
        auth_status: 'none',
        last_sync_at: null,
        created_at: '2026-12-13T00:00:00.000Z',
        active: id === 1 ? 1 : 0,
        until_found: 20,
        recent_limit: 0,
        detail_cache_days: 90,
        owner_user_id: 1,
      }) as never
    const ownerScope = { library: libRow(2), paths: {} as never, role: 'owner' } as LibraryScope
    // managed = 超管对别人的库：元信息可看，写操作一律 403（与 owner 的差别就在这里）
    const memberScope = { library: libRow(2), paths: {} as never, role: 'managed' } as LibraryScope
    const req = (method: string, url: string) => ({ method, url }) as never

    // 读操作永不拦
    assert.equal(checkWrite(req('GET', '/api/assets'), ownerScope), null)
    assert.equal(checkWrite(req('HEAD', '/api/stats'), null), null)

    // 例外：iCloud 登录与建库在「无库」状态也必须能过（首次引导就靠它们）
    assert.equal(checkWrite(req('POST', '/api/auth'), null), null)
    assert.equal(checkWrite(req('POST', '/api/libraries'), null), null)

    // 只读成员：任何写都 403，且文案点明是只读
    const readonly = checkWrite(req('DELETE', '/api/assets'), memberScope)
    assert.equal(readonly?.status, 403)
    assert.equal(readonly?.code, 'LIBRARY_READONLY')

    // owner 但库未挂载（挂载的是库 1）：删照片 409
    const notMounted = checkWrite(req('DELETE', '/api/assets'), ownerScope)
    assert.equal(notMounted?.status, 409)
    assert.equal(notMounted?.code, 'LIBRARY_NOT_MOUNTED')

    // 切库 / 改配置 / 删库不要求挂载——否则「切到库 2」会要求「已经在库 2」
    assert.equal(checkWrite(req('PATCH', '/api/libraries/2/active'), ownerScope), null)
    assert.equal(checkWrite(req('PATCH', '/api/libraries/2'), ownerScope), null)
    assert.equal(checkWrite(req('DELETE', '/api/libraries/2'), ownerScope), null)

    // 但切库仍要 owner：别人不能把你正看的库切成他的
    assert.equal(checkWrite(req('PATCH', '/api/libraries/2/active'), memberScope)?.status, 403)

    // 未知写路径按最严格处理（要求挂载），不给「新路由忘了登记」留后门
    const unknown = checkWrite(req('POST', '/api/something-new'), ownerScope)
    assert.equal(unknown?.status, 409)
    assert.equal(unknown?.code, 'LIBRARY_NOT_MOUNTED')

    // 无库时的写：明确说「没有可操作的库」，而不是笼统 403
    const noScope = checkWrite(req('POST', '/api/scan'), null)
    assert.equal(noScope?.status, 409)
    assert.equal(noScope?.code, 'NO_LIBRARY_SCOPE')
  } finally {
    h.done()
  }
})

/**
 * 被拦下的写操作也要留痕。
 *
 * 审计若是「成功后记一笔」，越权尝试就永远查不到——而那正是最该看的一类。
 * 这里用「访问别人的库」制造一条 404：库根本没解析出来，所以库名只能是 null，
 * 但「谁、什么时候、想写哪条路径」必须留下。
 */
test('审计：被拦下的越权写操作同样落库，带用户名与状态', async () => {
  const h = await setupWithApp()
  try {
    const res = await h.app.inject({
      method: 'POST',
      url: '/write?lib=1',
      remoteAddress: '192.168.1.23',
      cookies: { plib_sid: h.guestToken },
    })
    assert.equal(res.statusCode, 404)

    const rows = listAudit({ limit: 10 })
    assert.equal(rows.length, 1, '拒绝也要记一条')
    assert.equal(rows[0]!.status, 404)
    assert.equal(rows[0]!.username, 'guest')
    assert.equal(rows[0]!.library_name, null, '库没解析出来，库名只能为空')
    assert.equal(rows[0]!.method, 'POST')
    assert.equal(rows[0]!.path, '/write')

    // 读操作不记（一天几万次，会把有用的几十行淹掉）
    await h.app.inject({ method: 'GET', url: '/probe?lib=3', cookies: { plib_sid: h.guestToken } })
    assert.equal(listAudit({ limit: 10 }).length, 1, 'GET 不应产生审计行')
  } finally {
    await h.app.close()
    h.done()
  }
})
