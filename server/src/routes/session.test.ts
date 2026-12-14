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
import { registerErrorHandler } from '../core/errors.js'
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
  // 必须挂上真实错误处理器：接管冲突是 `throw new AppError(409, 'SESSION_ACTIVE', …, {device})`，
  // 不挂的话 Fastify 默认处理器会把它落成 `{statusCode, error, message}`，
  // `code` 与 `details` 全丢——那正好是前端要拿来判断「是不是接管确认」的两个字段。
  registerErrorHandler(app)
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

test('引导期：本机回环 GET /api/session 直接是超管（否则没人能设口令）', async () => {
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

test('引导期：别的设备一律 403 SETUP_REQUIRED，别让人对着登录表单试口令', async () => {
  const done = useTempMeta()
  bootstrapSuper() // 首启：超管已建，但还没设口令
  const app = await buildApp()
  try {
    // /api/session 必须放行：它是前端唯一能问出「现在是什么状态」的接口
    const info = await app.inject({ method: 'GET', url: '/api/session', remoteAddress: REMOTE })
    assert.equal(info.statusCode, 200)
    const state = info.json() as { user: unknown; local: boolean; needsSetup: boolean }
    assert.equal(state.user, null)
    assert.equal(state.local, false)
    assert.equal(state.needsSetup, true, '前端据此把登录页换成「去电脑上设置」')

    // 其余接口不装作「请登录」：那会把用户送进一个注定失败的循环
    const blocked = await app.inject({ method: 'GET', url: '/api/libraries', remoteAddress: REMOTE })
    assert.equal(blocked.statusCode, 403)
    assert.equal((blocked.json() as { code: string }).code, 'SETUP_REQUIRED')

    // 设口令本身也只认本机：否则局域网里谁先打开页面谁就能把这个号据为己有
    const remoteSetup = await app.inject({
      method: 'POST',
      url: '/api/session/setup',
      remoteAddress: REMOTE,
      payload: { password: 'hijack-123' },
    })
    assert.equal(remoteSetup.statusCode, 403)
    assert.equal((remoteSetup.json() as { code: string }).code, 'SETUP_LOCAL_ONLY')
  } finally {
    await app.close()
    done()
  }
})

test('首启设口令：本机设完立刻签发会话，之后回环不再自动签发', async () => {
  const done = useTempMeta()
  bootstrapSuper()
  const app = await buildApp()
  try {
    // 引导期：本机回环自动签成超管，否则没有任何人能调 setup（应用会锁死自己）
    const before = await app.inject({ method: 'GET', url: '/api/session' })
    assert.equal((before.json() as { needsSetup: boolean }).needsSetup, true)
    assert.ok(sidCookie(before.headers), '引导期本机应自动签发')

    const tooShort = await app.inject({
      method: 'POST',
      url: '/api/session/setup',
      payload: { password: '123' },
    })
    assert.equal(tooShort.statusCode, 400)

    const ok = await app.inject({
      method: 'POST',
      url: '/api/session/setup',
      payload: { password: 'right-horse-battery' },
    })
    assert.equal(ok.statusCode, 200)
    assert.equal((ok.json() as { user: { isSuper: boolean } }).user.isSuper, true)
    const cookie = sidCookie(ok.headers)
    assert.ok(cookie, '设完口令应直接登录，不能让用户马上再输一遍')

    // 再设一次：已经不是引导期了
    const again = await app.inject({
      method: 'POST',
      url: '/api/session/setup',
      payload: { password: 'another-one' },
    })
    assert.equal(again.statusCode, 409)
    assert.equal((again.json() as { code: string }).code, 'ALREADY_SETUP')

    // 关键行为：设过口令之后，本机回环**不再**免登录——口令对本机也真的生效
    const after = await app.inject({ method: 'GET', url: '/api/session' })
    const state = after.json() as { user: unknown; needsSetup: boolean }
    assert.equal(state.needsSetup, false)
    assert.equal(state.user, null, '没有 cookie 的本机请求不再自动签发')
    assert.equal(sidCookie(after.headers), null)
  } finally {
    await app.close()
    done()
  }
})

test('未设口令的普通账号不能远程登录：403 PASSWORD_NOT_SET（不是「口令错」）', async () => {
  const done = useTempMeta()
  const owner = bootstrapSuper().superUser
  // 超管先设口令（否则整个部署还在引导期），再造一个没口令的家人账号
  setPassword(owner.id, 'owner-pass-123')
  createUser({ username: '家人' })
  const app = await buildApp()
  try {
    const res = await app.inject({
      method: 'POST',
      url: '/api/session/login',
      remoteAddress: REMOTE,
      payload: { username: '家人', password: 'whatever' },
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

test('接管需确认：已有会话时登录回 409，force 才挤掉，被挤的那条真的失效', async () => {
  const done = useTempMeta()
  const owner = bootstrapSuper().superUser
  setPassword(owner.id, 'correct-horse')
  // 先造一条「手机」会话，模拟同一账号已经在别处登录
  const phone = issueSession(owner.id, 'iPhone Safari')
  const app = await buildApp()
  const login = (extra: Record<string, unknown> = {}) =>
    app.inject({
      method: 'POST',
      url: '/api/session/login',
      remoteAddress: REMOTE,
      payload: { username: owner.username, password: 'correct-horse', ...extra },
    })
  try {
    // ① 不带 force：口令正确，但先问一句「那台会被挤下去，你确定吗」
    const blocked = await login()
    assert.equal(blocked.statusCode, 409)
    const conflict = blocked.json() as { code: string; details: { device: string; lastSeenAt: string } }
    assert.equal(conflict.code, 'SESSION_ACTIVE')
    // 文案要能指出是哪台：用户决定「继续」之前得知道会踢掉谁
    assert.match(conflict.details.device, /iPhone/)
    assert.ok(conflict.details.lastSeenAt, '前端要显示「最近活动时间」帮用户判断')
    assert.equal(sidCookie(blocked.headers), null, '409 不能顺手签一条会话')
    assert.equal(listUserSessions(owner.id).length, 1, '409 也不能动现有会话')
    assert.equal(listUserSessions(owner.id)[0]!.token_hash, hashToken(phone.token))

    // ② 口令错时必须先 401：不能让「409 有人在用」变成用户名+在线状态的探针
    const wrong = await app.inject({
      method: 'POST',
      url: '/api/session/login',
      remoteAddress: REMOTE,
      payload: { username: owner.username, password: 'nope-nope' },
    })
    assert.equal(wrong.statusCode, 401, '接管判断在验口令之后，错误口令不该看到 409')

    // ③ force：确认接管，手机那台被挤掉
    const taken = await login({ force: true })
    assert.equal(taken.statusCode, 200)
    const cookie = sidCookie(taken.headers)
    assert.ok(cookie, 'force 登录成功必须带 set-cookie')
    assert.equal(listUserSessions(owner.id).length, 1, '单会话：始终只有一条')

    // ④ 旧的 cookie 真的不能用了，不是「列表里没显示」
    const dead = await app.inject({
      method: 'GET',
      url: '/api/session',
      remoteAddress: REMOTE,
      headers: { cookie: `plib_sid=${phone.token}` },
    })
    assert.equal((dead.json() as { user: unknown }).user, null)

    // ⑤ 带着自己那条 cookie 重登不该被自己挡住（比的是 token 不是 IP/UA）
    const relogin = await app.inject({
      method: 'POST',
      url: '/api/session/login',
      remoteAddress: REMOTE,
      headers: { cookie },
      payload: { username: owner.username, password: 'correct-horse' },
    })
    assert.equal(relogin.statusCode, 200, '同一台设备刷新后重新登录不该收到接管确认')
  } finally {
    await app.close()
    done()
  }
})

test('管理台：成员调 /api/users 回 403，超管回 200 且能看到所有账号', async () => {
  const done = useTempMeta()
  const owner = bootstrapSuper().superUser
  setPassword(owner.id, 'owner-pass-123')
  const member = createUser({ username: '家人', password: 'member-pass' })
  const app = await buildApp()
  try {
    // 两条会话直接签，避免依赖登录流程（登录已在上面单独测过）
    const memberSession = issueSession(member.id, 'iPad')
    const memberRes = await app.inject({
      method: 'GET',
      url: '/api/users',
      remoteAddress: REMOTE,
      headers: { cookie: `plib_sid=${memberSession.token}` },
    })
    assert.equal(memberRes.statusCode, 403)
    assert.equal((memberRes.json() as { code: string }).code, 'FORBIDDEN')

    // 超管自己登录拿会话：不再依赖「本机回环自动签发」（那只在引导期有效）
    const login = await app.inject({
      method: 'POST',
      url: '/api/session/login',
      remoteAddress: REMOTE,
      payload: { username: owner.username, password: 'owner-pass-123' },
    })
    const ownerRes = await app.inject({
      method: 'GET',
      url: '/api/users',
      remoteAddress: REMOTE,
      headers: { cookie: sidCookie(login.headers)! },
    })
    assert.equal(ownerRes.statusCode, 200)
    const { users } = ownerRes.json() as {
      users: Array<{ username: string; libraryCount: number; online: boolean; isSuper: boolean }>
    }
    assert.equal(users.length, 2)
    assert.ok(users.some((u) => u.username === '家人'))
    // 聚合字段存在；「家人」刚被签了会话 → online 为 true，这条断言顺带证明它不是写死的
    assert.equal(typeof users[0]!.libraryCount, 'number')
    assert.equal(typeof users[0]!.online, 'boolean')
    assert.equal(users.find((u) => u.username === '家人')!.online, true)
    assert.equal(users.find((u) => u.username === '家人')!.isSuper, false, '唯一超管可一眼看出')
    assert.ok(owner.username)
  } finally {
    await app.close()
    done()
  }
})

test('建号接口造不出第二个超管：传 role 被忽略，建出来仍是普通用户', async () => {
  const done = useTempMeta()
  const owner = bootstrapSuper().superUser
  setPassword(owner.id, 'owner-pass-123')
  const app = await buildApp()
  try {
    const login = await app.inject({
      method: 'POST',
      url: '/api/session/login',
      remoteAddress: REMOTE,
      payload: { username: owner.username, password: 'owner-pass-123' },
    })
    const res = await app.inject({
      method: 'POST',
      url: '/api/users',
      remoteAddress: REMOTE,
      headers: { cookie: sidCookie(login.headers)! },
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

test('改口令：自己那台留着，别人那台立刻下线', async () => {
  const done = useTempMeta()
  const owner = bootstrapSuper().superUser
  setPassword(owner.id, 'old-password')
  const member = createUser({ username: '家人', password: 'member-pass' })
  const app = await buildApp()
  try {
    // 已经设过口令 → 不是引导期，本机回环不再自动签发。走正常登录拿一条会话
    const login = await app.inject({
      method: 'POST',
      url: '/api/session/login',
      remoteAddress: REMOTE,
      payload: { username: owner.username, password: 'old-password' },
    })
    const current = sidCookie(login.headers)
    assert.ok(current, '登录应下发 cookie')

    const memberSession = issueSession(member.id, 'iPad')
    const memberHash = hashToken(memberSession.token)
    assert.equal(listUserSessions(member.id).length, 1)

    // 超管改自己的口令：当前这条必须留着（改口令不该把自己也踢出去）
    const self = await app.inject({
      method: 'PATCH',
      url: `/api/users/${owner.id}`,
      remoteAddress: REMOTE,
      headers: { cookie: current! },
      payload: { password: 'new-password' },
    })
    assert.equal(self.statusCode, 200)
    assert.equal(listUserSessions(owner.id).length, 1, '自己发起的那条会话应保留')
    assert.equal(listUserSessions(member.id)[0]!.token_hash, memberHash, '改自己的口令不该动别人的会话')

    // 旧口令失效、新口令可用（否则「改了口令」只对新登录生效，形同虚设）
    const oldPwd = await app.inject({
      method: 'POST',
      url: '/api/session/login',
      remoteAddress: REMOTE,
      payload: { username: owner.username, password: 'old-password' },
    })
    assert.equal(oldPwd.statusCode, 401)

    // 超管改别人的口令：那个人被强制下线（这是单会话下「踢下线」的唯一形态）
    const kick = await app.inject({
      method: 'PATCH',
      url: `/api/users/${member.id}`,
      remoteAddress: REMOTE,
      headers: { cookie: current! },
      payload: { password: 'member-new-yzkh' },
    })
    assert.equal(kick.statusCode, 200)
    assert.equal(listUserSessions(member.id).length, 0, '被改口令的账号所有会话作废')
    const dead = await app.inject({
      method: 'GET',
      url: '/api/session',
      remoteAddress: REMOTE,
      headers: { cookie: `plib_sid=${memberSession.token}` },
    })
    assert.equal((dead.json() as { user: unknown }).user, null, '旧 cookie 必须真的不认识')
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
