/**
 * 新建照片库（2026-12-14 补的回归护栏）
 *
 * 背景：meta.db v5 删掉了 `library_members`，但 `createLibrary` 里那段「成对写」的
 * INSERT 被漏了下来。表不在、语句还在 → 事务抛 `no such table` → `POST /api/libraries`
 * 直接 500。当时 516 例全绿却没抓到，原因是两条测试都绕开了这个入口：
 *   - `inputValidation.test.ts` 只测非法参数 400，进不到业务；
 *   - `db/libraries.test.ts` 是手写 SQL 插行，根本没调 `createLibrary`。
 *
 * 所以这里从 HTTP 打进去，走完整链路：schema → 身份 → 归属 → createLibrary → 行与目录。
 * 断言的重点不是「库名回显对不对」，而是**库真的落库了、归属是这个请求的人**。
 *
 * 已知副作用：`createLibrary` 的照片根固定在 `<仓库根>/PhotoLib/lib<id>`（项目约定，
 * 库目录程序独占）。测试会真的在 PhotoLib 下建一个空目录，因此建库前先记下已有目录、
 * 结束后**只删本次新增的那个**——`lib1/2/3` 是真实库目录，绝不能碰。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Fastify from 'fastify'
import { config, projectRoot } from '../config.js'
import { closeMetaDb, getMetaDb } from '../db/libraries.js'
import { registerValidation } from '../core/validation.js'
import { bootstrapSuper } from '../core/registry/bootstrap.js'
import { setPassword } from '../core/registry/users.js'
import { issueSession } from '../core/registry/sessions.js'
import { registerSession } from '../http/session.js'
import { registerLibraryScope } from '../http/library-scope.js'
import { resetCountCache } from '../libraries/counts.js'
import { registerLibraryRoutes } from './libraries.js'

const REMOTE = '192.168.1.78'

interface Harness {
  app: ReturnType<typeof Fastify>
  token: string
  ownerId: number
  done: () => void
}

/**
 * 造一个「已有一个激活库」的环境。
 *
 * 为什么要先有库：`createLibrary` 只在**首次建库**（当前无库）时激活新库，
 * 激活会触发 `switchToLibrary`（停 watcher / 清队列 / 开 library.db）。测试要锁的
 * 是「插行 + 派生路径 + 建目录」那段，先放一个库就能避开整条切换链，测得更窄也更稳。
 */
async function setup(): Promise<Harness> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'libcreate-'))
  const original = config.metaDbPath
  closeMetaDb()
  resetCountCache()
  config.metaDbPath = path.join(tmp, 'meta.db')

  const owner = bootstrapSuper().superUser
  // bootstrap 已经按 config.initialAdmin 写了密码；这里再设一次，只是为了
  // 让本文件用一个写死的口令（不依赖 .env 里的初始密码是什么）
  setPassword(owner.id, 'owner-crt7-291')

  const cacheDir = path.join(tmp, 'lib1')
  fs.mkdirSync(path.join(cacheDir, 'cookies'), { recursive: true })
  getMetaDb()
    .prepare(
      `INSERT INTO libraries (id, name, library_root, cache_dir, cookie_dir, account, auth_status, created_at, active, owner_user_id)
       VALUES (1, '已有的库', ?, ?, ?, NULL, 'none', ?, 1, ?)`,
    )
    .run(
      path.join(tmp, 'photos1'),
      cacheDir,
      path.join(cacheDir, 'cookies'),
      new Date().toISOString(),
      owner.id,
    )

  const app = Fastify({ logger: false })
  registerValidation(app)
  await registerSession(app)
  await registerLibraryScope(app)
  await registerLibraryRoutes(app)
  await app.ready()

  const photoLib = path.join(projectRoot, 'PhotoLib')
  const existingDirs = new Set(fs.existsSync(photoLib) ? fs.readdirSync(photoLib) : [])

  return {
    app,
    token: issueSession(owner.id, 'test').token,
    ownerId: owner.id,
    done: () => {
      closeMetaDb()
      config.metaDbPath = original
      // 只清理「开工前不存在的库目录」。真实库目录（lib1/2/3）在这里必须原样留下，
      // 无脑 rm 整个 PhotoLib 会直接删掉用户的照片库。
      for (const name of fs.existsSync(photoLib) ? fs.readdirSync(photoLib) : []) {
        if (existingDirs.has(name)) continue
        if (!name.startsWith('lib')) continue
        fs.rmSync(path.join(photoLib, name), { recursive: true, force: true })
      }
      try {
        fs.rmSync(tmp, { recursive: true, force: true })
      } catch {
        // Windows 偶发占用，临时目录留给系统清理
      }
    },
  }
}

test('建库成功：201、归属是发起人、路径按 lib<id> 派生', async () => {
  const h = await setup()
  try {
    const res = await h.app.inject({
      method: 'POST',
      url: '/api/libraries',
      remoteAddress: REMOTE,
      cookies: { plib_sid: h.token },
      payload: { name: '第二个库' },
    })
    // 这一条就是 P0 的正面证明：v5 之后建库能成功（不再写已删除的 library_members）
    assert.equal(res.statusCode, 201, `建库应成功，实际回：${res.statusCode} ${res.body}`)
    const { library } = res.json() as {
      library: { id: number; name: string; active: boolean }
    }
    assert.equal(library.name, '第二个库')
    assert.equal(library.active, false, '已有激活库时不抢激活')

    const row = getMetaDb()
      .prepare(`SELECT owner_user_id, library_root, cache_dir FROM libraries WHERE id = ?`)
      .get(library.id) as { owner_user_id: number; library_root: string; cache_dir: string }
    assert.equal(row.owner_user_id, h.ownerId, '归属必须是发起请求的人')
    assert.ok(row.library_root.endsWith(`lib${library.id}`), `照片根应按 id 派生，实际：${row.library_root}`)
    assert.ok(fs.existsSync(row.library_root), '照片根目录应已预建（建库即建目录）')
    assert.ok(row.cache_dir.startsWith(path.dirname(config.metaDbPath)), '缓存目录跟 meta.db 同盘')
  } finally {
    await h.app.close()
    h.done()
  }
})

test('未登录建库：401，不落任何行', async () => {
  const h = await setup()
  try {
    const before = (getMetaDb().prepare(`SELECT COUNT(*) AS n FROM libraries`).get() as { n: number }).n
    const res = await h.app.inject({
      method: 'POST',
      url: '/api/libraries',
      remoteAddress: REMOTE,
      payload: { name: '匿名库' },
    })
    assert.equal(res.statusCode, 401)
    const after = (getMetaDb().prepare(`SELECT COUNT(*) AS n FROM libraries`).get() as { n: number }).n
    assert.equal(after, before, '401 那次不能顺手建出库')
  } finally {
    await h.app.close()
    h.done()
  }
})

test('同一用户名下重名：409，且第二条不会落成第二个库', async () => {
  const h = await setup()
  try {
    const first = await h.app.inject({
      method: 'POST',
      url: '/api/libraries',
      remoteAddress: REMOTE,
      cookies: { plib_sid: h.token },
      payload: { name: '重名测试' },
    })
    assert.equal(first.statusCode, 201)

    const second = await h.app.inject({
      method: 'POST',
      url: '/api/libraries',
      remoteAddress: REMOTE,
      cookies: { plib_sid: h.token },
      payload: { name: '重名测试' },
    })
    assert.equal(second.statusCode, 409)
    assert.equal((second.json() as { error: string }).error, '库名已存在')
    const n = (
      getMetaDb().prepare(`SELECT COUNT(*) AS n FROM libraries WHERE name = ?`).get('重名测试') as {
        n: number
      }
    ).n
    assert.equal(n, 1)
  } finally {
    await h.app.close()
    h.done()
  }
})
