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
import { bootstrapOwner } from '../core/registry/bootstrap.js'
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
  bootstrapOwner()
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

test('本机回环：GET /api/session 直接是 owner（自动签发），local=true', async () => {
  const done = useTempMeta()
  const owner = bootstrapOwner().owner
  const app = await buildApp()
  try {
    const res = await app.inject({ method: 'GET', url: '/api/session' })
    const body = res.json() as { user: { username: string; role: string } | null; local: boolean }
    assert.equal(body.local, true)
    assert.equal(body.user?.username, owner.username)
    assert.equal(body.user?.role, 'owner')
  } finally {
    await app.close()
    done()
  }
})

test('未设口令的账号不能远程登录：403 PASSWORD_NOT_SET（不是「口令错」）', async () => {
  const done = useTempMeta()
  const owner = bootstrapOwner().owner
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
  const owner = bootstrapOwner().owner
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
  const owner = bootstrapOwner().owner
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

test('设备列表：current 只标自己，踢别人的 key 回 404，踢完列表少一条', async () => {
  const done = useTempMeta()
  const owner = bootstrapOwner().owner
  setPassword(owner.id, 'correct-horse')
  // 另造一条「手机」会话，模拟同一账号第二台设备
  const phone = issueSession(owner.id, 'iPhone Safari')
  const phoneHash = hashToken(phone.token)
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
    assert.equal(devices.length, 2)
    assert.equal(devices.filter((d) => d.current).length, 1, 'current 有且只有一条')
    assert.ok(
      devices.some((d) => d.key === phoneHash && !d.current),
      '手机那条应存在且不是 current',
    )

    // 不是自己的会话摘要 → 不能踢（key 是客户端可控参数，必须校验归属）
    const foreign = await app.inject({
      method: 'POST',
      url: '/api/session/devices/revoke',
      remoteAddress: REMOTE,
      headers: { cookie },
      payload: { key: 'f'.repeat(64) },
    })
    assert.equal(foreign.statusCode, 404)
    assert.equal(listUserSessions(owner.id).length, 2, '404 那次不能顺手删掉任何东西')

    const revoke = await app.inject({
      method: 'POST',
      url: '/api/session/devices/revoke',
      remoteAddress: REMOTE,
      headers: { cookie },
      payload: { key: phoneHash },
    })
    assert.equal(revoke.statusCode, 200)
    const after = revoke.json() as { devices: Array<{ key: string }> }
    assert.equal(after.devices.length, 1)
    assert.ok(!after.devices.some((d) => d.key === phoneHash))

    // 被踢的那台设备真的用不了了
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
  const owner = bootstrapOwner().owner
  const member = createUser({ username: '家人', password: 'member-pass', role: 'member' })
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

test('最后一个超管不能被降级：409 LAST_OWNER', async () => {
  const done = useTempMeta()
  const owner = bootstrapOwner().owner
  const app = await buildApp()
  try {
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/users/${owner.id}`,
      payload: { role: 'member' },
    })
    assert.equal(res.statusCode, 409)
    assert.equal((res.json() as { code: string }).code, 'LAST_OWNER')
    // 降级被拒后，库里那个账号必须还是 owner（不能出现「拒绝但改了」）
    assert.equal(findUserByName(owner.username)!.role, 'owner')
  } finally {
    await app.close()
    done()
  }
})

test('改自己的口令：保留当前会话，踢掉其它设备', async () => {
  const done = useTempMeta()
  const owner = bootstrapOwner().owner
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

test('会话条数上限：连续签发超过 10 条时，最旧的被丢弃，刚签的必须还在', async () => {
  const done = useTempMeta()
  const owner = bootstrapOwner().owner
  const issued = [] as string[]
  // 模拟「无 cookie 的脚本反复请求」：每次都会新签一条
  for (let i = 0; i < 14; i += 1) {
    issued.push(issueSession(owner.id, `agent-${i}`).token)
  }
  try {
    const rows = listUserSessions(owner.id)
    assert.equal(rows.length, 10, '上限是 10 条')
    // 最新的那条一定还在（同一毫秒内签发时会按 rowid 兜底排序，不能把刚签的删掉）
    assert.ok(rows.some((r) => r.token_hash === hashToken(issued[issued.length - 1]!)))
    // 最早的几条已经不在了
    assert.ok(!rows.some((r) => r.token_hash === hashToken(issued[0]!)))
  } finally {
    done()
  }
})
