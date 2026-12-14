/**
 * 应用账号登录 / 设备列表 / 管理台接口测试（阶段 4-C）
 *
 * 这一组测的是「谁在用这个应用」，最容易出的错不是功能不工作，而是**放得太宽**：
 * 未设口令也能远程登录、普通成员能进管理台、能踢别人的设备、踢完自己还留着会话。
 * 所以每个用例都盯着一个具体的「不该发生」。
 *
 * 远程请求用 `inject({ remoteAddress })` 模拟：`registerSession` 对回环会自动签发 owner，
 * 不指定远端地址就永远测不出未登录路径（这正是 3.5 时留下的盲区）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Fastify from 'fastify'
import { config } from '../config.js'
import { closeMetaDb } from '../db/libraries.js'
import { registerValidation } from '../core/validation.js'
import { bootstrapSuper } from '../core/registry/bootstrap.js'
import { createUser, findUserByName, setPassword } from '../core/registry/users.js'
import { issueSession, hashToken, listUserSessions } from '../core/registry/sessions.js'
import { registerSession } from '../http/session.js'
import { registerSessionRoutes } from './session.js'
import { registerUserRoutes } from './users.js'

const REMOTE = '192.168.1.50'

function useTempMeta(): () => void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sess-api-'))
  const original = config.metaDbPath
  config.metaDbPath = path.join(dir, 'meta.db')
  closeMetaDb()
  return () => {
    closeMetaDb()
    config.metaDbPath = original
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      // Windows 偶发占用，交给系统清理
    }
  }
}

async function buildApp() {
  const app = Fastify({ logger: false })
  registerValidation(app)
  await registerSession(app)
  await registerSessionRoutes(app)
  await registerUserRoutes(app)
  await app.ready()
  return app
}

/** 从 set-cookie 里取 plib_sid 的 `name=value` 片段（后续请求带回去） */
function sidCookie(headers: Record<string, unknown>): string | null {
  const raw = headers['set-cookie']
  if (!raw) return null
  const list = Array.isArray(raw) ? raw.map(String) : [String(raw)]
  const line = list.find((l) => l.startsWith('plib_sid='))
  return line ? line.split(';')[0]! : null
}

test('未登录的远程设备：GET /api/session 回 200 + user:null，不是 401', async () => {
  const done = useTempMeta()
  bootstrapSuper()
  const app = await buildApp()
  try {
    // 200 而不是 401：前端要靠它区分「没登录」和「后端坏了」。
    // 回 401 的话启动流程只会显示一个错误条，永远渲染不出登录页。
    const res = await app.inject({ method: 'GET', url: '/api/session', remoteAddress: REMOTE })
    assert.equal(res.statusCode, 200)
    const body = res.json() as { user: unknown; local: boolean; passwordAccounts: number }
    assert.equal(body.user, null)
    assert.equal(body.local, false)
    // 一个口令账号都没有：登录页据此提示「去电脑上设口令」，而不是让人反复试
    assert.equal(body.passwordAccounts, 0)
  } finally {
    await app.close()
    done()
  }
})

test('本机回环：GET /api/session 直接是超管（自动签发），local=true', async () => {
  const done = useTempMeta()
  const owner = bootstrapSuper().superUser
  const app = await buildApp()
  try {
    const res = await app.inject({ method: 'GET', url: '/api/session' })
    const body = res.json() as { user: { username: string; isSuper: boolean } | null; local: boolean }
    assert.equal(body.local, true)
    assert.equal(body.user?.username, owner.username)
    assert.equal(body.user?.isSuper, true)
  } finally {
    await app.close()
    done()
  }
})

test('未设口令的账号不能远程登录：403 PASSWORD_NOT_SET（不是「口令错」）', async () => {
  const done = useTempMeta()
  const owner = bootstrapSuper().superUser
  const app = await buildApp()
  try {
    const res = await app.inject({
      method: 'POST',
      url: '/api/session/login',
      remoteAddress: REMOTE,
      payload: { username: owner.username, password: 'whatever' },
    })
    // 文案必须指向「去设口令」：回「口令不正确」用户会一直重试一个不存在的口令
    assert.equal(res.statusCode, 403)
    const body = res.json() as { code: string }
    assert.equal(body.code, 'PASSWORD_NOT_SET')
    assert.equal(sidCookie(res.headers), null)
  } finally {
    await app.close()
    done()
  }
})

test('口令错误与用户名不存在回同一句 401（不做用户名枚举）', async () => {
  const done = useTempMeta()
  const owner = bootstrapSuper().superUser
  setPassword(owner.id, 'correct-horse')
  const app = await buildApp()
  try {
    const wrongPwd = await app.inject({
      method: 'POST',
      url: '/api/session/login',
      remoteAddress: REMOTE,
      payload: { username: owner.username, password: 'nope-nope' },
    })
    const noSuchUser = await app.inject({
      method: 'POST',
      url: '/api/session/login',
      remoteAddress: REMOTE,
      payload: { username: 'not-a-user', password: 'nope-nope' },
    })
    assert.equal(wrongPwd.statusCode, 401)
    assert.equal(noSuchUser.statusCode, 401)
    assert.equal(
      (wrongPwd.json() as { error: string }).error,
      (noSuchUser.json() as { error: string }).error,
      '两种失败必须同一句文案，否则等于告诉攻击者「这个用户名存在」',
    )
  } finally {
    await app.close()
    done()
  }
})

test('口令正确：下发 plib_sid，之后远程请求就认成这个人', async () => {
  const done = useTempMeta()
  const owner = bootstrapSuper().superUser
  setPassword(owner.id, 'correct-horse')
  const app = await buildApp()
  try {
    const login = await app.inject({
      method: 'POST',
      url: '/api/session/login',
      remoteAddress: REMOTE,
      payload: { username: owner.username, password: 'correct-horse' },
    })
    assert.equal(login.statusCode, 200)
    const cookie = sidCookie(login.headers)
    assert.ok(cookie, '登录成功必须带 set-cookie')

    const me = await app.inject({
      method: 'GET',
      url: '/api/session',
      remoteAddress: REMOTE,
      headers: { cookie: cookie! },
    })
    const body = me.json() as { user: { username: string } | null; local: boolean }
    assert.equal(body.user?.username, owner.username)
    // 远程设备即使登录了，local 仍然是 false：它决定前端显不显示「这台是主机」
    assert.equal(body.local, false)
  } finally {
    await app.close()
    done()
  }
})

test('单会话：登录会顶掉先前那台设备，列表只剩当前一台', async () => {
  const done = useTempMeta()
  const owner = bootstrapSuper().superUser
  setPassword(owner.id, 'correct-horse')
  // 先造一条「手机」会话，模拟同一账号已经在别处登录
  const phone = issueSession(owner.id, 'iPhone Safari')
  const app = await buildApp()
  try {
    const login = await app.inject({
      method: 'POST',
      url: '/api/session/login',
      remoteAddress: REMOTE,
      payload: { username: owner.username, password: 'correct-horse' },
    })
    const cookie = sidCookie(login.headers)!

    const list = await app.inject({
      method: 'GET',
      url: '/api/session/devices',
      remoteAddress: REMOTE,
      headers: { cookie },
    })
    const { devices } = list.json() as { devices: Array<{ key: string; current: boolean }> }
    assert.equal(devices.length, 1, '单会话：只剩当前这一台')
    assert.equal(devices[0]!.current, true)

    // 不是自己的会话摘要 → 不能踢（key 是客户端可控参数，必须校验归属）
    const foreign = await app.inject({
      method: 'POST',
      url: '/api/session/devices/revoke',
      remoteAddress: REMOTE,
      headers: { cookie },
      payload: { key: 'f'.repeat(64) },
    })
    assert.equal(foreign.statusCode, 404)
    assert.equal(listUserSessions(owner.id).length, 1, '404 那次不能顺手删掉任何东西')

    // 先前那台设备是真的失效了，不是只在列表里藏起来
    const dead = await app.inject({
      method: 'GET',
      url: '/api/session',
      remoteAddress: REMOTE,
      headers: { cookie: `plib_sid=${phone.token}` },
    })
    assert.equal((dead.json() as { user: unknown }).user, null)
  } finally {
    await app.close()
    done()
  }
})

test('管理台：成员调 /api/users 回 403，超管回 200 且能看到所有账号', async () => {
  const done = useTempMeta()
  const owner = bootstrapSuper().superUser
  const member = createUser({ username: '家人', password: 'member-pass' })
  const app = await buildApp()
  try {
    // 成员会话直接签一条，避免依赖登录流程（登录已在上面单独测过）
    const memberSession = issueSession(member.id, 'iPad')
    const memberRes = await app.inject({
      method: 'GET',
      url: '/api/users',
      remoteAddress: REMOTE,
      headers: { cookie: `plib_sid=${memberSession.token}` },
    })
    assert.equal(memberRes.statusCode, 403)

    const ownerRes = await app.inject({ method: 'GET', url: '/api/users' })
    assert.equal(ownerRes.statusCode, 200)
    const { users } = ownerRes.json() as {
      users: Array<{ username: string; libraryCount: number; deviceCount: number }>
    }
    assert.equal(users.length, 2)
    assert.ok(users.some((u) => u.username === '家人'))
    // 聚合字段存在（值在这里是 0：没有库、也没有会话）
    assert.equal(typeof users[0]!.libraryCount, 'number')
    assert.equal(typeof users[0]!.deviceCount, 'number')
    assert.ok(owner.username)
  } finally {
    await app.close()
    done()
  }
})

test('建号接口造不出第二个超管：传 role 被忽略，建出来仍是普通用户', async () => {
  const done = useTempMeta()
  const owner = bootstrapSuper().superUser
  const app = await buildApp()
  try {
    const res = await app.inject({
      method: 'POST',
      url: '/api/users',
      payload: { username: '假超管', role: 'owner' },
    })
    assert.equal(res.statusCode, 201)
    assert.equal(findUserByName('假超管')!.is_super, 0, '唯一超管是产品约束，建号接口不提供角色入参')
    assert.equal(owner.is_super, 1)
  } finally {
    await app.close()
    done()
  }
})

test('改自己的口令：保留当前会话，踢掉其它设备', async () => {
  const done = useTempMeta()
  const owner = bootstrapSuper().superUser
  setPassword(owner.id, 'old-password')
  const app = await buildApp()
  try {
    // 本机回环拿到一条当前会话（cookie 里是刚签发的 plib_sid）
    const local = await app.inject({ method: 'GET', url: '/api/session' })
    const current = sidCookie(local.headers)
    assert.ok(current, '回环请求应拿到自动签发的 cookie')
    const other = issueSession(owner.id, '旧手机')
    const otherHash = hashToken(other.token)

    const res = await app.inject({
      method: 'PATCH',
      url: `/api/users/${owner.id}`,
      headers: { cookie: current! },
      payload: { password: 'new-password' },
    })
    assert.equal(res.statusCode, 200)
    const after = listUserSessions(owner.id)
    assert.equal(after.length, 1, '只应剩下发起请求的这台设备')
    assert.ok(!after.some((s) => s.token_hash === otherHash), '旧手机的会话必须被删掉')

    // 旧会话真的不能用了（不是「列表里没显示」）
    const dead = await app.inject({
      method: 'GET',
      url: '/api/session',
      remoteAddress: REMOTE,
      headers: { cookie: `plib_sid=${other.token}` },
    })
    assert.equal((dead.json() as { user: unknown }).user, null)
    // 新口令可登录
    const relogin = await app.inject({
      method: 'POST',
      url: '/api/session/login',
      remoteAddress: REMOTE,
      payload: { username: owner.username, password: 'new-password' },
    })
    assert.equal(relogin.statusCode, 200)
  } finally {
    await app.close()
    done()
  }
})

test('单会话：连续签发 14 次，表里始终只有最新一条', async () => {
  const done = useTempMeta()
  const owner = bootstrapSuper().superUser
  const issued = [] as string[]
  // 模拟「无 cookie 的脚本反复请求」：每次都会新签一条，并顶掉上一条
  for (let i = 0; i < 14; i += 1) {
    issued.push(issueSession(owner.id, `agent-${i}`).token)
  }
  try {
    const rows = listUserSessions(owner.id)
    assert.equal(rows.length, 1, '单会话：不是「上限几条」，而是只有一条')
    assert.equal(rows[0]!.token_hash, hashToken(issued[issued.length - 1]!), '留下的必须是最新的')
    assert.ok(!rows.some((r) => r.token_hash === hashToken(issued[0]!)), '最早那条已经被顶掉')
  } finally {
    done()
  }
})
