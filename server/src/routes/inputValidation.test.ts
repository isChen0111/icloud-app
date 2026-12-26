/**
 * 路由入参校验测试（阶段 2-3）
 *
 * 验收口径：**每个迁到 zod 的路由都有 400 用例**，且 400 响应同时带 `error` 与 `code`。
 * 这里用 `app.inject` 打真实路由，而不是直接测 schema.safeParse——后者只能证明
 * 「schema 会报错」，证明不了「schema 真的挂在路由上」（阶段 2-1 的教训：
 * 测试造的前置条件和真实路径不一致时，全绿也说明不了问题）。
 *
 * 覆盖 auth（2 个入口）与 libraries（4 个入口）。这些都是「形状错了」的分支，
 * 校验发生在 handler 之前，所以不会起 icloudpd、也不会碰真实库。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Fastify, { type FastifyInstance } from 'fastify'
import { registerErrorHandler, ErrorCodes } from '../core/errors.js'
import { registerValidation } from '../core/validation.js'
import { registerAuthRoutes } from './auth.js'
import { registerLibraryRoutes } from './libraries.js'
import { config } from '../config.js'
import { closeMetaDb } from '../db/libraries.js'

/** 造一个只挂这两个路由文件的 app；meta.db 指向临时目录，绝不碰 server/cache */
async function makeApp(): Promise<{ app: FastifyInstance; cleanup: () => void }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'input-validation-'))
  const original = config.metaDbPath
  config.metaDbPath = path.join(dir, 'meta.db')
  closeMetaDb()

  const app = Fastify({ logger: false })
  registerErrorHandler(app)
  registerValidation(app)
  await registerAuthRoutes(app)
  await registerLibraryRoutes(app)
  await app.ready()

  return {
    app,
    cleanup: () => {
      closeMetaDb()
      config.metaDbPath = original
      try {
        fs.rmSync(dir, { recursive: true, force: true })
      } catch {
        // Windows 偶发占用，交给系统清理
      }
    },
  }
}

/** 断言：400 + 同时有 error/code，且 error 指到具体字段 */
function assertBadRequest(body: { error?: unknown; code?: unknown }, expectedText: RegExp): void {
  assert.equal(
    body.code,
    ErrorCodes.INVALID_ARGUMENT,
    `code 应为 INVALID_ARGUMENT，实际 ${String(body.code)}`,
  )
  assert.ok(typeof body.error === 'string', 'error 字段必须是字符串')
  assert.match(body.error as string, expectedText, `错误文案应包含「${expectedText}」：${String(body.error)}`)
}

test('POST /api/auth：缺 libraryId → 400，并指出是哪个字段', async () => {
  const { app, cleanup } = await makeApp()
  try {
    const res = await app.inject({ method: 'POST', url: '/api/auth', payload: { username: 'a@b.com' } })
    assert.equal(res.statusCode, 400)
    assertBadRequest(res.json(), /libraryId/)
  } finally {
    await app.close()
    cleanup()
  }
})

test('POST /api/auth：libraryId 为 0 / 负数 / 小数 / 非数字 → 全部 400', async () => {
  const { app, cleanup } = await makeApp()
  try {
    for (const libraryId of [0, -1, 1.5, 'abc', null]) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/auth',
        payload: { libraryId, username: 'a@b.com' },
      })
      assert.equal(res.statusCode, 400, `libraryId=${String(libraryId)} 应被拒`)
      assertBadRequest(res.json(), /libraryId/)
    }
  } finally {
    await app.close()
    cleanup()
  }
})

test('POST /api/auth：Apple ID 为空 → 400「请输入 Apple ID」', async () => {
  const { app, cleanup } = await makeApp()
  try {
    for (const username of ['', '   ', null]) {
      const res = await app.inject({ method: 'POST', url: '/api/auth', payload: { libraryId: 1, username } })
      assert.equal(res.statusCode, 400, `username=${JSON.stringify(username)} 应被拒`)
      assertBadRequest(res.json(), /请输入 Apple ID/)
    }
  } finally {
    await app.close()
    cleanup()
  }
})

test('POST /api/auth：Apple ID 不再限制邮箱格式，邮箱与带区号手机号都能通过校验', async () => {
  const { app, cleanup } = await makeApp()
  try {
    for (const username of [
      'a@b.com',
      '8613383818925',
      '+8613800138000',
      '+86 138-0013-8000',
      '+1 (415) 555-0100',
    ]) {
      const res = await app.inject({ method: 'POST', url: '/api/auth', payload: { libraryId: 1, username } })
      assert.notEqual(res.statusCode, 400, `username=${JSON.stringify(username)} 不应在校验层被拒`)
      assert.equal(res.statusCode, 404, `临时库不存在，应进入业务路由后返回 404：${JSON.stringify(username)}`)
    }
  } finally {
    await app.close()
    cleanup()
  }
})

test('POST /api/auth：非邮箱且不含数字的 Apple ID → 400', async () => {
  const { app, cleanup } = await makeApp()
  try {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth',
      payload: { libraryId: 1, username: 'abc' },
    })
    assert.equal(res.statusCode, 400)
    assertBadRequest(res.json(), /请输入正确的 Apple ID/)
  } finally {
    await app.close()
    cleanup()
  }
})

test('POST /api/auth/input：空值 / 非字符串 → 400「输入不能为空」', async () => {
  const { app, cleanup } = await makeApp()
  try {
    for (const payload of [{}, { value: '' }, { value: 123 }, { value: null }]) {
      const res = await app.inject({ method: 'POST', url: '/api/auth/input', payload })
      assert.equal(res.statusCode, 400, `payload=${JSON.stringify(payload)} 应被拒`)
      assertBadRequest(res.json(), /输入不能为空/)
    }
  } finally {
    await app.close()
    cleanup()
  }
})

test('POST /api/libraries：缺 name / 空名 / 超长 / 非法字符 → 400（文案沿用 validateLibraryName）', async () => {
  const { app, cleanup } = await makeApp()
  try {
    const cases: [unknown, RegExp][] = [
      [{}, /库名不能为空/],
      [{ name: '   ' }, /库名不能为空/],
      [{ name: 'a'.repeat(33) }, /不能超过 32 个字符/],
      [{ name: '坏:名' }, /不能包含/],
      [{ name: 123 }, /库名不能为空/],
    ]
    for (const [payload, expected] of cases) {
      const res = await app.inject({ method: 'POST', url: '/api/libraries', payload: payload as object })
      assert.equal(res.statusCode, 400, `payload=${JSON.stringify(payload)} 应被拒`)
      assertBadRequest(res.json(), expected)
    }
  } finally {
    await app.close()
    cleanup()
  }
})

test('PATCH /api/libraries/:id/active：旧激活接口已移除 → 404', async () => {
  const { app, cleanup } = await makeApp()
  try {
    for (const id of ['abc', '0', '-3', '1.5']) {
      const res = await app.inject({ method: 'PATCH', url: `/api/libraries/${id}/active` })
      assert.equal(res.statusCode, 404, `id=${id} 的旧接口应不再存在`)
    }
  } finally {
    await app.close()
    cleanup()
  }
})

test('PATCH /api/libraries/:id/config：detailCacheDays 为负 / 非整数 → 400，文案保持原样', async () => {
  const { app, cleanup } = await makeApp()
  try {
    for (const detailCacheDays of [-1, 1.5, 'abc']) {
      const res = await app.inject({
        method: 'PATCH',
        url: '/api/libraries/1/config',
        payload: { detailCacheDays },
      })
      assert.equal(res.statusCode, 400, `detailCacheDays=${String(detailCacheDays)} 应被拒`)
      assertBadRequest(res.json(), /detailCacheDays 必须是不小于 0 的整数/)
    }
  } finally {
    await app.close()
    cleanup()
  }
})

test('PATCH /api/libraries/:id/config：untilFound 非数字 → 400；合法形状但库不存在 → 404', async () => {
  const { app, cleanup } = await makeApp()
  try {
    const bad = await app.inject({
      method: 'PATCH',
      url: '/api/libraries/1/config',
      payload: { untilFound: 'abc' },
    })
    assert.equal(bad.statusCode, 400)
    assertBadRequest(bad.json(), /untilFound 必须是数字/)

    // 形状对了才轮到业务判断：不存在的库 → 404 + code
    const notFound = await app.inject({
      method: 'PATCH',
      url: '/api/libraries/999999/config',
      payload: { detailCacheDays: 30 },
    })
    assert.equal(notFound.statusCode, 404)
    assert.equal(notFound.json().code, ErrorCodes.NOT_FOUND)
    assert.equal(notFound.json().error, '库不存在')
  } finally {
    await app.close()
    cleanup()
  }
})

test('DELETE /api/libraries/:id：非法 id → 400', async () => {
  const { app, cleanup } = await makeApp()
  try {
    const res = await app.inject({ method: 'DELETE', url: '/api/libraries/abc' })
    assert.equal(res.statusCode, 400)
    assertBadRequest(res.json(), /id 必须是/)
  } finally {
    await app.close()
    cleanup()
  }
})
