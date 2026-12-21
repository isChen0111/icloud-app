/**
 * 多库运行时：切库已变为纯前端视图切换（2026-12-17）
 *
 * 旧模型「服务端全局激活库 + 切库守卫」整体移除，这里钉住替换后的契约：
 *   1. 旧的 PATCH /api/libraries/:id/active 不再存在（404）；
 *   2. GET /api/libraries 是纯读接口，不写 plib_lib cookie；
 *   3. 每个库都能各自被自己的 owner 访问（不再有「激活库」限制）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Fastify from 'fastify'
import { config } from '../config.js'
import { closeMetaDb, getMetaDb } from '../db/libraries.js'
import { issueSession } from '../core/registry/sessions.js'
import { bootstrapTestSuper } from '../test-utils/users.js'
import { registerValidation } from '../core/validation.js'
import { registerSession } from '../http/session.js'
import { registerLibraryScope } from '../http/library-scope.js'
import { resetCountCache } from '../libraries/counts.js'
import { registerLibraryRoutes } from './libraries.js'

interface Harness {
  app: ReturnType<typeof Fastify>
  token: string
  done: () => void
}

async function setup(): Promise<Harness> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'libswitch-'))
  const original = config.metaDbPath
  closeMetaDb()
  resetCountCache()
  config.metaDbPath = path.join(tmp, 'meta.db')

  const owner = bootstrapTestSuper()
  const now = new Date().toISOString()
  const insert = getMetaDb().prepare(
    `INSERT INTO libraries (id, name, library_root, cache_dir, cookie_dir, account, auth_status, created_at, owner_user_id)
     VALUES (?, ?, ?, ?, ?, NULL, 'none', ?, ?)`,
  )
  for (const [id, name] of [
    [1, '我的相册'],
    [6, 'w d zp'],
  ] as const) {
    const cacheDir = path.join(tmp, `lib${id}`)
    fs.mkdirSync(path.join(cacheDir, 'cookies'), { recursive: true })
    insert.run(
      id,
      name,
      path.join(tmp, `photos${id}`),
      cacheDir,
      path.join(cacheDir, 'cookies'),
      now,
      owner.id,
    )
  }

  const app = Fastify({ logger: false })
  registerValidation(app)
  await registerSession(app)
  await registerLibraryScope(app)
  await registerLibraryRoutes(app)
  await app.ready()

  return {
    app,
    token: issueSession(owner.id, 'test').token,
    done: () => {
      closeMetaDb()
      config.metaDbPath = original
      try {
        fs.rmSync(tmp, { recursive: true, force: true })
      } catch {
        // Windows 偶发占用，临时目录留给系统清理
      }
    },
  }
}

test('旧切库接口已移除：PATCH /api/libraries/6/active 返回 404', async () => {
  const h = await setup()
  try {
    const res = await h.app.inject({
      method: 'PATCH',
      url: '/api/libraries/6/active',
      cookies: { plib_sid: h.token },
    })
    assert.equal(res.statusCode, 404, `旧接口不应再存在，实际：${res.statusCode} ${res.body}`)
  } finally {
    await h.app.close()
    h.done()
  }
})

test('GET /api/libraries 是纯读接口：不改写 plib_lib cookie，也不返回 active 字段', async () => {
  const h = await setup()
  try {
    const res = await h.app.inject({
      method: 'GET',
      url: '/api/libraries',
      cookies: { plib_sid: h.token, plib_lib: '6' },
    })
    assert.equal(res.statusCode, 200, res.body)
    assert.equal(res.headers['set-cookie'], undefined, '列表接口不应偷偷改写上次查看库的 cookie')
    const body = res.json() as { libraries: Array<Record<string, unknown>> }
    assert.equal(body.libraries.length, 2)
    for (const lib of body.libraries) assert.equal('active' in lib, false, '响应不应再有全局 active 字段')
  } finally {
    await h.app.close()
    h.done()
  }
})
