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
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import Fastify from 'fastify'
import { config } from '../config.js'
import { getDb } from '../db/index.js'
import { closeMetaDb, getMetaDb } from '../db/libraries.js'
import { issueSession } from '../core/registry/sessions.js'
import { createUser } from '../core/registry/users.js'
import { bootstrapTestSuper } from '../test-utils/users.js'
import { enterLibraryScope, libraryPaths } from '../core/libraryRuntime.js'
import { registerSession } from './session.js'
import { registerAuditLog } from './audit.js'
import { registerSessionRoutes } from '../routes/session.js'
import { registerValidation } from '../core/validation.js'
import { listAudit } from '../core/audit.js'
import {
  canRead,
  canWrite,
  checkRead,
  checkReadWithoutScope,
  checkWrite,
  registerLibraryScope,
  resolveLibraryScope,
  resolveReadRule,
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
  // zod 校验器：会话路由声明了 body schema，不注册会在建路由时直接抛
  // `data/required must be array`（Fastify 拿 zod 对象当 JSON Schema 编译）
  registerValidation(app)
  await registerSession(app)
  await registerLibraryScope(app)
  await registerAuditLog(app)
  // 会话路由也要挂：登录/登出/改密码是**唯一**不受身份闸约束的一组接口，
  // 只挂钩子不挂路由的话，测「未登录能不能进登录页」只会得到 404，测了个寂寞
  await registerSessionRoutes(app)

  // 探针：故意 await 一次，给并发用例制造交错窗口
  app.get('/api/probe', async (req) => {
    await new Promise((r) => setTimeout(r, 15))
    const probe = getDb().prepare(`SELECT v FROM probe LIMIT 1`).get() as { v: string } | undefined
    return {
      scopedId: libraryPaths().libraryId,
      dbMarker: probe?.v ?? null,
      role: req.libraryScope?.role ?? null,
    }
  })

  // 写操作探针：走 canWrite，回 403/409 与错误码
  app.post('/api/write', async (req, reply) => {
    const scope = req.libraryScope
    if (!scope) return reply.code(400).send({ error: 'no scope' })
    const verdict = canWrite(scope as LibraryScope, '删除照片')
    if (verdict.ok === false)
      return reply.code(verdict.status).send({ error: verdict.message, code: verdict.code })
    return { ok: true }
  })

  /**
   * 真实路径的读探针（`/api/assets` 在 READ_RULES 里）。
   *
   * 它必须放在 `/api/` 前缀下，否则测不到钩子里的读闸与身份闸。
   * 返回 `dbMarker` 是关键：它证明「handler 真的读到了哪个库的数据」——
   * 只看状态码会漏掉「回了 200 但读到别人的库」这种更糟的情况。
   */
  app.get('/api/assets', async (req) => {
    const probe = getDb().prepare(`SELECT v FROM probe LIMIT 1`).get() as { v: string } | undefined
    return {
      dbMarker: probe?.v ?? null,
      scopedId: libraryPaths().libraryId,
      role: req.libraryScope?.role ?? null,
    }
  })

  await app.ready()
  return app
}

function setup(): Harness {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'libscope-'))
  const original = config.metaDbPath
  closeMetaDb()
  config.metaDbPath = path.join(tmp, 'meta.db')

  const owner = bootstrapTestSuper()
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
      url: '/api/probe?lib=3',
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

test('显式指定库的请求不回写 plib_lib；无显式库的请求仍会记住默认库', async () => {
  const h = await setupWithApp()
  try {
    const explicit = await h.app.inject({
      method: 'GET',
      url: '/api/assets?lib=3',
      cookies: { plib_sid: h.guestToken },
    })
    assert.equal(explicit.statusCode, 200)
    assert.equal(
      explicit.headers['set-cookie'],
      undefined,
      '带 ?lib= 的读请求（如缩略图）不能回写 Cookie，否则晚到的响应会把切库结果写回旧库',
    )

    const implicit = await h.app.inject({
      method: 'GET',
      url: '/api/probe',
      cookies: { plib_sid: h.guestToken },
    })
    assert.deepEqual(implicit.json(), { scopedId: 3, dbMarker: 'lib3', role: 'owner' })
    const setCookie = implicit.headers['set-cookie']
    const cookieText = Array.isArray(setCookie) ? setCookie.join('; ') : String(setCookie ?? '')
    assert.match(cookieText, /plib_lib=3(?:;|$)/, '无 Cookie 时仍应记住解析出的默认库')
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
      url: '/api/probe?lib=1',
      remoteAddress: '192.168.1.23',
      cookies: { plib_sid: h.guestToken },
    })
    assert.equal(res.statusCode, 404)
    assert.equal((res.json() as { code: string }).code, 'LIBRARY_NOT_FOUND')

    // 顺带：不存在的库 id 得到完全相同的响应，无法据此判断「存在但无权」
    const missing = await h.app.inject({
      method: 'GET',
      url: '/api/probe?lib=999',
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
      url: '/api/probe',
      remoteAddress: '192.168.1.23',
      cookies: { plib_sid: h.ownerToken },
    })
    assert.deepEqual(asOwner.json(), { scopedId: 1, dbMarker: 'lib1', role: 'owner' })

    // guest 只有库 3，激活库 1 不可见 → 落到他可见的那个库
    const asGuest = await h.app.inject({
      method: 'GET',
      url: '/api/probe',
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
        url: '/api/probe?lib=1',
        remoteAddress: '192.168.1.23',
        cookies: { plib_sid: h.ownerToken },
      }),
      h.app.inject({
        method: 'GET',
        url: '/api/probe?lib=3',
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
      url: '/api/write?lib=1',
      remoteAddress: '192.168.1.23',
      cookies: { plib_sid: h.guestToken },
    })
    assert.equal(notMine.statusCode, 404)
    assert.equal((notMine.json() as { code: string }).code, 'LIBRARY_NOT_FOUND')

    // owner 对库 2 有写权限，但库 2 不是后台挂载库（挂载的是 active=1 的库 1）→ 409
    const notMounted = await h.app.inject({
      method: 'POST',
      url: '/api/write?lib=2',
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
    const managedScope = { library: libRow(2), paths: {} as never, role: 'managed' } as LibraryScope
    const req = (method: string, url: string) => ({ method, url }) as never

    // 读操作永不拦
    assert.equal(checkWrite(req('GET', '/api/assets'), ownerScope), null)
    assert.equal(checkWrite(req('HEAD', '/api/stats'), null), null)

    // 例外：iCloud 登录与建库在「无库」状态也必须能过（首次引导就靠它们）
    assert.equal(checkWrite(req('POST', '/api/auth'), null), null)
    assert.equal(checkWrite(req('POST', '/api/libraries'), null), null)

    // managed：任何写都 403，且文案/码与「只读」区分开（这是别人的库，不是「你只读」）
    const managed = checkWrite(req('DELETE', '/api/assets'), managedScope)
    assert.equal(managed?.status, 403)
    assert.equal(managed?.code, 'LIBRARY_MANAGED_ONLY')

    // owner 但库未挂载（挂载的是库 1）：删照片 409
    const notMounted = checkWrite(req('DELETE', '/api/assets'), ownerScope)
    assert.equal(notMounted?.status, 409)
    assert.equal(notMounted?.code, 'LIBRARY_NOT_MOUNTED')

    // 切库 / 改配置 / 删库不要求挂载——否则「切到库 2」会要求「已经在库 2」
    assert.equal(checkWrite(req('PATCH', '/api/libraries/2/active'), ownerScope), null)
    assert.equal(checkWrite(req('PATCH', '/api/libraries/2'), ownerScope), null)
    assert.equal(checkWrite(req('DELETE', '/api/libraries/2'), ownerScope), null)

    /**
     * `PATCH /api/libraries/:id/config`（同步参数 + 详情缓存天数）同样不要求挂载。
     *
     * 这条曾经漏了：规则表里只有 `^/api/libraries/\d+$`（精确到库本身），
     * `:id/config` 落进「未知路径 = 修改照片库 + 要求挂载」的默认分支。
     * 后果不是安全漏洞而是**正常操作被 409**：`LibsTab` 的「详情大图缓存」面板
     * 对每张库卡片都渲染，在非激活库上改保留期就会撞上「请先切换到该库」，
     * 而那句文案对「改一个配置项」来说是答非所问。
     */
    assert.equal(checkWrite(req('PATCH', '/api/libraries/2/config'), ownerScope), null)
    // 放宽的只有挂载这一条，归属照旧：超管改别人库的配置仍是 403
    assert.equal(checkWrite(req('PATCH', '/api/libraries/2/config'), managedScope)?.status, 403)

    // 但切库仍要 owner：超管不能把别人的库切成自己的激活库
    // （这是 §4「激活库只接受 owner」那条安全边界的直接体现）
    assert.equal(checkWrite(req('PATCH', '/api/libraries/2/active'), managedScope)?.status, 403)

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
 * S3 的读闸（checkRead）。
 *
 * 这一组是「超管能读元信息、读不到资产」的唯一机械保证：
 * `enterLibraryScope` 只在 owner 分支发生，但即使将来有人在 managed 分支补了 enter，
 * 这道闸也必须先拦住 `GET /api/assets?lib=N`。
 */
test('读权限：managed 禁止库内容，owner 放行，未知 API 默认拒绝', () => {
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
        active: 0,
        until_found: 20,
        recent_limit: 0,
        detail_cache_days: 90,
        owner_user_id: 1,
      }) as never
    const ownerScope = { library: libRow(3), paths: {} as never, role: 'owner' } as LibraryScope
    const managedScope = { library: libRow(3), paths: {} as never, role: 'managed' } as LibraryScope
    const req = (url: string, method = 'GET') => ({ method, url }) as never

    // 会返回照片内容的接口：managed 全部 403，错误码统一是 MANAGED_ONLY
    const contentPaths = [
      '/api/assets?lib=3',
      '/api/assets/12?lib=3',
      '/api/assets/12/info?lib=3',
      '/api/thumb/12?size=grid&lib=3',
      '/api/video/12/poster?size=grid&lib=3',
      '/api/video/12/stream?lib=3',
      '/api/search?q=IMG&lib=3',
      '/api/dates?lib=3',
      '/api/stats?lib=3',
      '/api/duplicates?lib=3',
      '/api/clouddiff/items?lib=3',
      '/api/clouddiff/ids?lib=3',
      '/api/migrate/candidates?lib=3',
      '/api/migrate/verdicts?lib=3',
      '/api/thumbnails/failed?lib=3',
      // 运行态单例：虽然不是照片，但 migrate 的 current 是文件名，
      // clouddiff 的 message 带 icloudpd 原始输出，同样不能给 managed 看
      '/api/library/3/sync?lib=3',
      '/api/clouddiff/state?lib=3',
      '/api/migrate/state?lib=3',
      '/api/libraries/3/import?lib=3',
      '/api/thumb-cache?lib=3',
      '/api/thumb-cache/detail?lib=3',
    ]
    for (const url of contentPaths) {
      const denied = checkRead(req(url), managedScope)
      assert.equal(denied?.status, 403, `${url} 应被拦下`)
      assert.equal(denied?.code, 'LIBRARY_MANAGED_ONLY', `${url} 的码应为 managed`)
    }

    // owner 读同样这些接口一律放行
    for (const url of contentPaths) {
      assert.equal(checkRead(req(url), ownerScope), null, `${url} 对 owner 应放行`)
    }

    // 明确列出的非库接口仍不按库判
    for (const url of ['/api/env', '/api/session', '/api/libraries', '/api/auth']) {
      assert.equal(checkRead(req(url), managedScope), null, `${url} 应走明确豁免`)
    }

    // 新增 API 读路由即使忘记登记，也默认按 owner 权限处理
    const unknown = req('/api/new-content?lib=3')
    assert.equal(resolveReadRule('/api/new-content?lib=3')?.action, '访问照片库内容')
    assert.equal(checkRead(unknown, managedScope)?.code, 'LIBRARY_MANAGED_ONLY')
    assert.equal(checkRead(unknown, ownerScope), null)
    assert.equal(checkReadWithoutScope(req('/api/new-content'))?.code, 'NO_LIBRARY_SCOPE')

    // 写请求不由读闸处理，继续交给 WRITE_RULES
    assert.equal(checkRead(req('/api/new-content', 'POST'), managedScope), null)
  } finally {
    h.done()
  }
})

/**
 * 静态核对：只有明确列出的非库接口可以豁免读权限；其他 API 路由必须受 owner 闸保护。
 *
 * 新增未知 API 读接口会默认要求 owner；若把它加入不按库判的前缀（如 session/users），
 * 则必须在下面说明理由，避免豁免范围被无意扩大。
 *
 * 做法：直接扫 `routes/*.ts` 源码里的 `app.get(` / `typed.get(` 字面量路径，
 * 确认新路由不会意外命中 `READ_EXEMPTIONS`。
 */
test('静态核对：GET 路由只有显式豁免接口不按库判', async () => {
  const { readdirSync, readFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const routesDir = join(import.meta.dirname, '..', 'routes')

  /** 不按库判的读接口：理由必须写清，否则下一个人无从判断能不能改 */
  const intentionallyUnscoped: Record<string, string> = {
    '/api/session': '回答「你是谁」，是库作用域的前提，检查顺序上不可能反过来',
    '/api/users': '管理台，权限在 handler 里认 is_super，比库作用域更严',
    '/api/users/:id/libraries': '管理台聚合视图，只给计数与库名，不给任何内容',
    '/api/env': '只回一个 localAccess 布尔值，与库无关',
    '/api/auth': '认证会话按 authLibraryId 判归属（handler 内），不是 URL 里的库',
    '/api/libraries': '库列表，本身已按 listLibraryIdsOf 过滤，只有自己的库',
  }

  const found = new Set<string>()
  for (const file of readdirSync(routesDir)) {
    if (!file.endsWith('.ts') || file.endsWith('.test.ts')) continue
    const src = readFileSync(join(routesDir, file), 'utf8')
    for (const m of src.matchAll(/\b(?:app|typed)\.(?:get|head)\(\s*'([^']+)'/g)) {
      found.add(m[1]!)
    }
  }
  assert.ok(found.size >= 15, `扫到的 GET 路由太少（${found.size}），正则可能失效了`)

  const unexpectedExemptions: string[] = []
  for (const route of found) {
    const concrete = route.replace(/:[A-Za-z_]\w*/g, '3')
    if (intentionallyUnscoped[route]) {
      assert.equal(resolveReadRule(concrete), null, `${route} 应保持非库接口豁免`)
      continue
    }
    if (!resolveReadRule(concrete)) unexpectedExemptions.push(route)
  }
  assert.deepEqual(
    unexpectedExemptions,
    [],
    `以下 GET 路由意外命中了非库接口豁免：\n${unexpectedExemptions.join('\n')}\n` +
      `若确属安全的非库接口，请在 intentionallyUnscoped 中登记并说明理由`,
  )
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
      url: '/api/write?lib=1',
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
    assert.equal(rows[0]!.path, '/api/write')

    // 读操作不记（一天几万次，会把有用的几十行淹掉）
    await h.app.inject({ method: 'GET', url: '/api/probe?lib=3', cookies: { plib_sid: h.guestToken } })
    assert.equal(listAudit({ limit: 10 }).length, 1, 'GET 不应产生审计行')
  } finally {
    await h.app.close()
    h.done()
  }
})

/**
 * S3 的端到端验收（真实路径 + 真实钩子）。
 *
 * 前两组用例是纯函数级，只能证明「判定函数说对了」。这一组走 `/api/assets`——
 * 它在 READ_RULES 里，也是方案 §4 点名的「超管读别人照片」通道。
 *
 * 最关键的一条不是状态码，而是 `dbMarker`：超管用 `?lib=3` 请求时，
 * 若上下文被切过去了，handler 会读到 lib3 的数据，即便再被别的东西拦住也没意义。
 * 所以断言同时看「403」与「没读到 lib3」。
 */
test('超管用 ?lib=别人的库：403 且 handler 读不到别人的数据（上下文没切过去）', async () => {
  const h = await setupWithApp()
  try {
    // guest 的库是 3；owner 是超管，对库 3 只有 managed 关系
    const res = await h.app.inject({
      method: 'GET',
      url: '/api/assets?lib=3',
      remoteAddress: '192.168.1.23',
      cookies: { plib_sid: h.ownerToken },
    })
    assert.equal(res.statusCode, 403)
    const body = res.json() as { code: string; error: string }
    assert.equal(body.code, 'LIBRARY_MANAGED_ONLY')
    // 文案必须说「不属于你」，而不是「不存在」——超管在管理台确实看得见这个库
    assert.match(body.error, /不属于你/)

    // 反向确认：同一条请求换成 guest 本人 → 200 且读到 lib3
    const mine = await h.app.inject({
      method: 'GET',
      url: '/api/assets?lib=3',
      remoteAddress: '192.168.1.23',
      cookies: { plib_sid: h.guestToken },
    })
    assert.equal(mine.statusCode, 200)
    assert.deepEqual(mine.json(), { dbMarker: 'lib3', scopedId: 3, role: 'owner' })
  } finally {
    await h.app.close()
    h.done()
  }
})

test('超管对别人的库也不能写、不能切成激活库（managed 的权限止于元信息）', async () => {
  const h = await setupWithApp()
  try {
    // 写别人的库：403 MANAGED_ONLY（不是「只读」——那是给已删掉的成员档留的码）
    const write = await h.app.inject({
      method: 'POST',
      url: '/api/write?lib=3',
      remoteAddress: '192.168.1.23',
      cookies: { plib_sid: h.ownerToken },
    })
    assert.equal(write.statusCode, 403)
    assert.equal((write.json() as { code: string }).code, 'LIBRARY_MANAGED_ONLY')

    // 切别人的库为激活库：这是 §4 那条安全边界的核心——
    // 一旦允许，mountedLibraryPaths 就指向别人的库，之后所有后台写都落在别人数据上
    const activate = await h.app.inject({
      method: 'PATCH',
      url: '/api/libraries/3/active',
      remoteAddress: '192.168.1.23',
      cookies: { plib_sid: h.ownerToken },
    })
    assert.equal(activate.statusCode, 403)
    assert.equal((activate.json() as { code: string }).code, 'LIBRARY_MANAGED_ONLY')
  } finally {
    await h.app.close()
    h.done()
  }
})

test('匿名：不带 cookie 请求 /api/assets 一律 401（去本机化后补的登录闸）', async () => {
  const h = await setupWithApp()
  try {
    // 未登录且不带 ?lib=：以前会解析成「无库」→ 读放行 → handler 对挂载库出图。
    // 这是「去本机化」移除回环自动会话后暴露的洞，实测确认过能读到真实照片。
    const res = await h.app.inject({ method: 'GET', url: '/api/assets', remoteAddress: '192.168.1.23' })
    assert.equal(res.statusCode, 401)
    assert.equal((res.json() as { code: string }).code, 'UNAUTHENTICATED')

    // 带一个非法库参数也一样：闸在作用域解析之前，轮不到它
    const withLib = await h.app.inject({
      method: 'GET',
      url: '/api/assets?lib=3',
      remoteAddress: '192.168.1.23',
    })
    assert.equal(withLib.statusCode, 401)
  } finally {
    await h.app.close()
    h.done()
  }
})

test('静态页面不受库作用域闸约束：未登录 + 残留 plib_lib cookie 请求 / 不能回 401', async () => {
  const h = await setupWithApp()
  try {
    // 起因（2026-12-16 实测）：cookie 按域名共享、不区分端口，开发版（8899）留下的 plib_lib
    // 会被绿色包（8900）带上；库作用域钩子若对非 /api/ 路径也解析，就会把 index.html 拦成
    // 一段 JSON 401，页面根本打不开。静态资源不该经过库作用域，应落到路由层（这里没挂静态 → 404）。
    for (const url of ['/', '/index.html', '/assets/app.js']) {
      const res = await h.app.inject({
        method: 'GET',
        url,
        cookies: { plib_lib: '1' },
        remoteAddress: '127.0.0.1',
      })
      assert.notEqual(res.statusCode, 401, `${url} 不应被库作用域闸拦成 401`)
      assert.notEqual((res.json() as { code?: string }).code, 'UNAUTHENTICATED')
    }
    // API 侧仍然照拦：同样的 cookie 下 /api/assets 还是 401
    const api = await h.app.inject({
      method: 'GET',
      url: '/api/assets',
      cookies: { plib_lib: '1' },
      remoteAddress: '127.0.0.1',
    })
    assert.equal(api.statusCode, 401)
  } finally {
    await h.app.close()
    h.done()
  }
})

test('会话三件套在未登录时仍可用（否则永远进不去登录页）', async () => {
  const h = await setupWithApp()
  try {
    // 问身份：200 + user:null（不是 401——前端要据此渲染登录页而不是红条）
    const who = await h.app.inject({ method: 'GET', url: '/api/session', remoteAddress: '192.168.1.23' })
    assert.equal(who.statusCode, 200)

    // 登录：能到 handler（密码错回 401 LOGIN_FAILED，而不是被闸拦成 UNAUTHENTICATED）
    const login = await h.app.inject({
      method: 'POST',
      url: '/api/session/login',
      remoteAddress: '192.168.1.23',
      payload: { username: 'guest', password: 'wrong-pass' },
    })
    assert.equal(login.statusCode, 401)
    assert.equal((login.json() as { code: string }).code, 'LOGIN_FAILED', '必须走到 handler 的密码校验')

    // 登出：未登录也算成功，不能 401（否则前端登出会卡住）
    const logout = await h.app.inject({
      method: 'POST',
      url: '/api/session/logout',
      remoteAddress: '192.168.1.23',
    })
    assert.equal(logout.statusCode, 200)

    // 改密码**不**在豁免名单里：未登录必须 401
    const pwd = await h.app.inject({
      method: 'POST',
      url: '/api/session/password',
      remoteAddress: '192.168.1.23',
      payload: { currentPassword: 'a', newPassword: 'bbbbbb' },
    })
    assert.equal(pwd.statusCode, 401, '改密码必须要求已登录')
  } finally {
    await h.app.close()
    h.done()
  }
})

/**
 * `plib_lib` cookie 越权提示的修复（S3 一并处理）。
 *
 * cookie 是「上次看哪个库」的**提示**，浏览器里留一年。换账号登录后它指向别人的库，
 * 旧实现照旧采信 → 作用域解析成别人的库 → 404，用户连库列表都打不开。
 * 新口径：cookie 里的库必须是自己名下的，否则当没这条 cookie。
 */
test('cookie 指向别人的库时不采信：自动回落到自己的库', async () => {
  const h = await setupWithApp()
  try {
    // guest 的 cookie 指向 owner 的库 1 —— 他根本没有这个库
    const res = await h.app.inject({
      method: 'GET',
      url: '/api/assets',
      remoteAddress: '192.168.1.23',
      cookies: { plib_sid: h.guestToken, plib_lib: '1' },
    })
    assert.equal(res.statusCode, 200, '不该因为一条脏 cookie 就 404')
    // 回落到他唯一可见的库 3，而不是照 cookie 去读库 1
    assert.deepEqual(res.json(), { dbMarker: 'lib3', scopedId: 3, role: 'owner' })
  } finally {
    await h.app.close()
    h.done()
  }
})

test('cookie 指向自己的库时正常采信（未带 ?lib= 的多库用户能续上上次看的库）', async () => {
  const h = await setupWithApp()
  try {
    // owner 有库 1（激活）与库 2。cookie 指 2 → 应落到库 2，而不是激活库 1
    const res = await h.app.inject({
      method: 'GET',
      url: '/api/assets',
      remoteAddress: '192.168.1.23',
      cookies: { plib_sid: h.ownerToken, plib_lib: '2' },
    })
    assert.equal(res.statusCode, 200)
    assert.deepEqual(res.json(), { dbMarker: 'lib2', scopedId: 2, role: 'owner' })
  } finally {
    await h.app.close()
    h.done()
  }
})

/**
 * 首启设置：全新安装创建第一个管理员。
 *
 * 两件事一起钉：① 一个账号都没有时 `POST /api/session/setup` 不带 cookie 也能用，
 * 不需要任何库；② 审计里记的是「首次设置管理员」，不是默认分支的「修改照片库」。
 *
 * ②曾经真的记错过：这条路径只被 `isScopeExempt` 整段放行，从没在
 * `exemptWriteAction` 里登记，于是一路落进 `resolveWriteRule` 的默认分支
 * （`{ action: '修改照片库', requireMount: true }`）。权限上没出事（写闸根本没被问到），
 * 但日志把「装好这个家的第一个管理员」写成「修改照片库」，事后翻记录会误判。
 */
test('首启设置：空库能创建唯一超管，审计记「首次设置管理员」', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'libscope-setup-'))
  const original = config.metaDbPath
  closeMetaDb()
  config.metaDbPath = path.join(tmp, 'meta.db')
  const app = await buildApp()
  try {
    const res = await app.inject({
      method: 'POST',
      url: '/api/session/setup',
      remoteAddress: '127.0.0.1',
      payload: { username: 'owner', nickname: '管理员', password: 'test-pass' },
    })
    assert.equal(res.statusCode, 200, res.body)

    const rows = listAudit({ limit: 10 })
    assert.equal(rows.length, 1, '首启这条写操作要留痕')
    assert.equal(rows[0]!.action, '首次设置管理员')
    assert.equal(rows[0]!.path, '/api/session/setup')
    assert.equal(rows[0]!.status, 200)
    // 用户名是空的：审计在 onResponse 里取的是 `request.currentUser`，而那是
    // `onRequest` 阶段解析的——首启这一刻「谁在操作」还没有答案，账号正是这次请求
    // 造出来的。记 null 不算错，但这条日志只能说「有人建了管理员」，说不出是谁。
    assert.equal(rows[0]!.username, null)
    assert.equal(rows[0]!.library_id, null, '首启不涉及任何库')
  } finally {
    await app.close()
    closeMetaDb()
    config.metaDbPath = original
    try {
      fs.rmSync(tmp, { recursive: true, force: true })
    } catch {
      // Windows 偶发占用
    }
  }
})

/**
 * 同一个 TCP 连接上的第二个请求，不能沿用第一个请求的库。
 *
 * `app.inject()` 每条请求自带独立上下文，测不到这一层：真实浏览器走 keep-alive，
 * 一条 socket 会连续跑几十个请求。作用域一旦被存到「连接」或「模块全局」上，
 * 第二个请求就会带着第一个的库往下走——用户看到别人的照片。
 *
 * 这里用真 socket：guest 先读自己的库 3（200、lib3），紧接着读库 1（必须 404）。
 * 末尾那条 `localPort` 断言是**这条用例的前提**：两次必须真的复用同一条连接，
 * 否则它只是在重复上面的 inject 用例，看着绿却没有意义。
 */
test('keep-alive 同连接顺序请求：第二条不沿用上一条的库', async () => {
  const h = await setupWithApp()
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 })
  try {
    const address = await h.app.listen({ port: 0, host: '127.0.0.1' })
    const base = new URL(address)
    const get = (p: string) =>
      new Promise<{ status: number; body: string; localPort?: number }>((resolve, reject) => {
        const req = http.request(
          {
            host: base.hostname,
            port: base.port,
            path: p,
            agent,
            headers: { cookie: `plib_sid=${h.guestToken}` },
          },
          (res) => {
            let body = ''
            res.setEncoding('utf8')
            res.on('data', (chunk: string) => (body += chunk))
            res.on('end', () =>
              resolve({ status: res.statusCode ?? 0, body, localPort: res.socket?.localPort }),
            )
          },
        )
        req.on('error', reject)
        req.end()
      })

    const first = await get('/api/assets?lib=3')
    assert.equal(first.status, 200)
    assert.match(first.body, /"dbMarker":"lib3"/)

    const second = await get('/api/assets?lib=1')
    assert.equal(second.status, 404, '同一连接上的第二条请求仍必须被拒')
    assert.match(second.body, /LIBRARY_NOT_FOUND/)
    assert.doesNotMatch(second.body, /lib1/, '不能把库 1 的数据带出来')

    assert.equal(second.localPort, first.localPort, '两次必须是同一条连接，否则没测到复用')
  } finally {
    agent.destroy()
    await h.app.close()
    h.done()
  }
})
