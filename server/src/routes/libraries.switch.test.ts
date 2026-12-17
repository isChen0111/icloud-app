/**
 * 切库失败（409）的回归护栏：
 *   1. 报错文案必须指向真正的执行库（当前激活库），不是请求要切过去的目标库；
 *   2. 失败的切库不能把 plib_lib Cookie 写成目标库，否则 /api/stats 会读到另一个库，
 *      界面出现「顶栏 A、统计 B、照片墙 B」的混合状态。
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
import { cloudDiffState, resetCloudDiffState } from '../clouddiff/state.js'
import { scanProgress } from '../scanner/state.js'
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
    `INSERT INTO libraries (id, name, library_root, cache_dir, cookie_dir, account, auth_status, created_at, active, owner_user_id)
     VALUES (?, ?, ?, ?, ?, NULL, 'none', ?, ?, ?)`,
  )
  for (const [id, name, active] of [
    [1, '我的相册', 1],
    [6, 'w d zp', 0],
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
      active,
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
      scanProgress.status = 'idle'
      scanProgress.libraryId = 0
      scanProgress.message = ''
      resetCloudDiffState()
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

test('扫描中切库 409：提示写执行库「我的相册」，Cookie 纠正回激活库而不是目标库', async () => {
  const h = await setup()
  try {
    scanProgress.status = 'scanning'
    scanProgress.libraryId = 1
    scanProgress.message = '正在扫描'

    // 模拟浏览器里已经残留了被旧 bug 写歪的 plib_lib=6
    const res = await h.app.inject({
      method: 'PATCH',
      url: '/api/libraries/6/active',
      cookies: { plib_sid: h.token, plib_lib: '6' },
    })
    assert.equal(res.statusCode, 409, `应被守卫拒绝，实际：${res.statusCode} ${res.body}`)
    const body = res.json() as { error: string }
    assert.equal(body.error, '照片库「我的相册」扫描进行中，请稍候再切换')

    const setCookie = res.headers['set-cookie']
    const cookieText = Array.isArray(setCookie) ? setCookie.join('; ') : String(setCookie ?? '')
    assert.match(cookieText, /plib_lib=1(?:;|$)/, `失败切库应把 Cookie 钉回激活库 1，实际：${cookieText}`)
    assert.doesNotMatch(cookieText, /plib_lib=6(?:;|$)/, '失败切库不能把 Cookie 写成目标库 6')
  } finally {
    await h.app.close()
    h.done()
  }
})

test('库列表会把脏 Cookie 自愈回真正的激活库', async () => {
  const h = await setup()
  try {
    const res = await h.app.inject({
      method: 'GET',
      url: '/api/libraries',
      cookies: { plib_sid: h.token, plib_lib: '6' },
    })
    assert.equal(res.statusCode, 200, res.body)
    const setCookie = res.headers['set-cookie']
    const cookieText = Array.isArray(setCookie) ? setCookie.join('; ') : String(setCookie ?? '')
    assert.match(cookieText, /plib_lib=1(?:;|$)/, `应把 Cookie 钉回激活库 1，实际：${cookieText}`)
    assert.doesNotMatch(cookieText, /plib_lib=6(?:;|$)/)
  } finally {
    await h.app.close()
    h.done()
  }
})

test('对齐检查中切库 409：提示同样指向执行库；首次无 Cookie 也不会被写成目标库', async () => {
  const h = await setup()
  try {
    scanProgress.status = 'idle'
    scanProgress.libraryId = 0
    cloudDiffState.status = 'running'
    cloudDiffState.libraryId = 1

    const res = await h.app.inject({
      method: 'PATCH',
      url: '/api/libraries/6/active',
      cookies: { plib_sid: h.token },
    })
    assert.equal(res.statusCode, 409)
    const body = res.json() as { error: string }
    assert.equal(body.error, '照片库「我的相册」云端对齐检查执行中，请先等待完成或取消后再切换照片库')

    const setCookie = res.headers['set-cookie']
    const cookieText = Array.isArray(setCookie) ? setCookie.join('; ') : String(setCookie ?? '')
    assert.match(cookieText, /plib_lib=1(?:;|$)/)
    assert.doesNotMatch(cookieText, /plib_lib=6(?:;|$)/)
  } finally {
    await h.app.close()
    h.done()
  }
})
