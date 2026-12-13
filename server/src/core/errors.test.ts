/**
 * 统一错误契约测试（阶段 2-2）
 *
 * 验收口径只有一条但要求全覆盖：**任何失败响应都同时有 `error` 与 `code`**。
 * 这里按「错误从哪来」分五种来源各测一条，外加两条不变量
 * （成功响应不被加工、已有精确码不被覆盖）——它们才是这个钩子最容易写错的地方。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import Fastify from 'fastify'
import {
  AppError,
  ErrorCodes,
  badRequest,
  codeForStatus,
  conflict,
  registerErrorHandler,
} from './errors.js'

/** 造一个只挂错误契约 + 几条样例路由的 app（端口不监听，走 inject） */
async function makeApp() {
  const app = Fastify({ logger: false })
  registerErrorHandler(app)

  app.get('/bad', async (_req, reply) => reply.code(400).send({ error: '参数不对' }))
  app.get('/busy', async (_req, reply) => reply.code(409).send({ error: '库忙', code: 'LIB_BUSY' }))
  app.get('/app-error', async () => {
    throw badRequest('库名不能为空')
  })
  app.get('/conflict', async () => {
    throw conflict('该 Apple ID 已绑定到库「库A」', 'ACCOUNT_TAKEN')
  })
  app.get('/boom', async () => {
    throw new Error('数据库连接串 postgres://user:pass@10.0.0.1 崩了')
  })
  app.get('/ok', async () => ({ ok: true }))
  app.get('/html', async (_req, reply) => reply.code(404).type('text/html').send('<h1>没有</h1>'))
  app.post(
    '/need-name',
    {
      schema: {
        body: {
          type: 'object',
          required: ['name'],
          properties: { name: { type: 'string' } },
        },
      },
    },
    async () => ({ ok: true }),
  )
  await app.ready()
  return app
}

test('手写 4xx：补上 code，error 文案一字不改', async () => {
  const app = await makeApp()
  try {
    const res = await app.inject({ method: 'GET', url: '/bad' })
    assert.equal(res.statusCode, 400)
    const body = res.json()
    assert.equal(body.error, '参数不对', '文案必须保持原样（前端直接展示）')
    assert.equal(body.code, ErrorCodes.BAD_REQUEST)
  } finally {
    await app.close()
  }
})

test('已显式给精确码：不被状态码兜底覆盖', async () => {
  const app = await makeApp()
  try {
    const body = (await app.inject({ method: 'GET', url: '/busy' })).json()
    assert.equal(body.code, 'LIB_BUSY')
    assert.equal(body.error, '库忙')
  } finally {
    await app.close()
  }
})

test('抛 AppError：状态码/机器码/文案按抛出内容落成响应', async () => {
  const app = await makeApp()
  try {
    const bad = await app.inject({ method: 'GET', url: '/app-error' })
    assert.equal(bad.statusCode, 400)
    assert.deepEqual(bad.json(), { error: '库名不能为空', code: ErrorCodes.INVALID_ARGUMENT })

    const taken = await app.inject({ method: 'GET', url: '/conflict' })
    assert.equal(taken.statusCode, 409)
    assert.deepEqual(taken.json(), { error: '该 Apple ID 已绑定到库「库A」', code: 'ACCOUNT_TAKEN' })
  } finally {
    await app.close()
  }
})

test('未预期异常：对外只说「服务器内部错误」，内部细节不上网', async () => {
  const app = await makeApp()
  try {
    const res = await app.inject({ method: 'GET', url: '/boom' })
    assert.equal(res.statusCode, 500)
    const body = res.json()
    assert.equal(body.code, ErrorCodes.INTERNAL)
    assert.equal(body.error, '服务器内部错误')
    assert.ok(!res.body.includes('postgres://'), '内部异常消息（含连接串）绝不能出现在响应里')
  } finally {
    await app.close()
  }
})

test('schema 校验失败：400 + INVALID_ARGUMENT', async () => {
  const app = await makeApp()
  try {
    const res = await app.inject({ method: 'POST', url: '/need-name', payload: {} })
    assert.equal(res.statusCode, 400)
    const body = res.json()
    assert.equal(body.code, ErrorCodes.INVALID_ARGUMENT)
    assert.ok(typeof body.error === 'string' && body.error.length > 0, 'error 字段必须存在')
  } finally {
    await app.close()
  }
})

test('未知路由 404：也带 code', async () => {
  const app = await makeApp()
  try {
    const res = await app.inject({ method: 'GET', url: '/nope' })
    assert.equal(res.statusCode, 404)
    assert.equal(res.json().code, ErrorCodes.NOT_FOUND)
  } finally {
    await app.close()
  }
})

test('成功响应与非 JSON 错误体不被加工', async () => {
  const app = await makeApp()
  try {
    const ok = await app.inject({ method: 'GET', url: '/ok' })
    assert.deepEqual(ok.json(), { ok: true }, '200 响应不能凭空多出 code')

    const html = await app.inject({ method: 'GET', url: '/html' })
    assert.equal(html.statusCode, 404)
    assert.equal(html.body, '<h1>没有</h1>', '非 JSON 响应原样返回，不能被塞进 JSON')
  } finally {
    await app.close()
  }
})

test('codeForStatus：常见状态码有固定码，其余退化为 HTTP_<status> 保证不空', () => {
  assert.equal(codeForStatus(409), ErrorCodes.CONFLICT)
  assert.equal(codeForStatus(413), ErrorCodes.PAYLOAD_TOO_LARGE)
  assert.equal(codeForStatus(418), 'HTTP_418')
  assert.equal(codeForStatus(599), 'HTTP_599')
})

test('AppError 可带 details（给前端定位用的附加信息）', async () => {
  const app = Fastify({ logger: false })
  registerErrorHandler(app)
  app.get('/detail', async () => {
    throw new AppError(422, 'BAD_DATE', '日期不合法', { field: 'from' })
  })
  await app.ready()
  try {
    const body = (await app.inject({ method: 'GET', url: '/detail' })).json()
    assert.deepEqual(body, { error: '日期不合法', code: 'BAD_DATE', details: { field: 'from' } })
  } finally {
    await app.close()
  }
})
