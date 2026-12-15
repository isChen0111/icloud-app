/**
 * 应用账号登录 / 管理台接口测试
 *
 * 这一组测的是「谁在用这个应用」，最容易出的错不是功能不工作，而是**放得太宽**：
 * 无密码账号也能登、普通成员能进管理台、接管不确认就顶掉别人、改完密码旧会话还活着。
 * 所以每个用例都盯着一个具体的「不该发生」。
 *
 * 2026-12-14 起没有「本机免登录」：所有设备一视同仁，远程地址不再影响判定。
 * `remoteAddress` 仍然显式传，是为了让用例读起来像真实局域网请求。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Fastify from 'fastify'
import { config } from '../config.js'
import { closeMetaDb, getMetaDb } from '../db/libraries.js'
import { registerValidation } from '../core/validation.js'
import { registerErrorHandler } from '../core/errors.js'
import { createUser, findUserByName } from '../core/registry/users.js'
import { issueSession, hashToken, listUserSessions } from '../core/registry/sessions.js'
import { registerSession } from '../http/session.js'
import { registerSessionRoutes } from './session.js'
import { registerUserRoutes } from './users.js'
import { bootstrapTestSuper, TEST_ADMIN_PASSWORD } from '../test-utils/users.js'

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

const loginAs = (app: Awaited<ReturnType<typeof buildApp>>, payload: Record<string, unknown>) =>
  app.inject({ method: 'POST', url: '/api/session/login', remoteAddress: REMOTE, payload })

test('空白安装：GET /api/session 回 setupRequired，不是 401', async () => {
  const done = useTempMeta()
  const app = await buildApp()
  try {
    const res = await app.inject({ method: 'GET', url: '/api/session', remoteAddress: REMOTE })
    assert.equal(res.statusCode, 200)
    assert.deepEqual(res.json(), {
      user: null,
      setupRequired: true,
      setupDefaults: config.initialAdmin,
    })
    const defaultLogin = await loginAs(app, { username: config.initialAdmin.username, password: '123456' })
    assert.equal(defaultLogin.statusCode, 401, '空白安装不能使用旧的公开默认口令登录')
  } finally {
    await app.close()
    done()
  }
})

test('首次设置：创建管理员并登录；成功后再次设置被拒绝', async () => {
  const done = useTempMeta()
  const app = await buildApp()
  try {
    const crossOrigin = await app.inject({
      method: 'POST',
      url: '/api/session/setup',
      remoteAddress: REMOTE,
      headers: { origin: 'http://attacker.example' },
      payload: {
        username: 'attacker',
        nickname: '攻击者',
        password: TEST_ADMIN_PASSWORD,
      },
    })
    assert.equal(crossOrigin.statusCode, 403)
    assert.equal(crossOrigin.json().code, 'SETUP_ORIGIN_DENIED')

    const invalidPassword = await app.inject({
      method: 'POST',
      url: '/api/session/setup',
      remoteAddress: REMOTE,
      payload: {
        username: config.initialAdmin.username,
        nickname: config.initialAdmin.nickname,
        password: 'short',
      },
    })
    assert.equal(invalidPassword.statusCode, 400)
    assert.equal((await app.inject({ method: 'GET', url: '/api/session' })).json().setupRequired, true)

    const res = await app.inject({
      method: 'POST',
      url: '/api/session/setup',
      remoteAddress: REMOTE,
      payload: {
        username: config.initialAdmin.username,
        nickname: config.initialAdmin.nickname,
        password: TEST_ADMIN_PASSWORD,
      },
    })
    assert.equal(res.statusCode, 200)
    const body = res.json() as { user: { username: string; usesInitialPassword: boolean } }
    assert.equal(body.user.username, config.initialAdmin.username)
    assert.equal(body.user.usesInitialPassword, false)
    const cookie = sidCookie(res.headers)
    assert.ok(cookie, '首次设置必须自动登录')
    assert.equal(
      (await loginAs(app, { username: config.initialAdmin.username, password: '123456' })).statusCode,
      401,
      '新管理员只能用首次设置时自选的口令登录',
    )

    const secondSetup = await app.inject({
      method: 'POST',
      url: '/api/session/setup',
      remoteAddress: REMOTE,
      payload: {
        username: 'secondadmin',
        nickname: '第二管理员',
        password: 'another-test-password',
      },
    })
    assert.equal(secondSetup.statusCode, 409)
    assert.equal(secondSetup.json().code, 'SETUP_COMPLETED')

    const session = await app.inject({
      method: 'GET',
      url: '/api/session',
      headers: { cookie: cookie! },
    })
    assert.equal(session.json().setupRequired, false)
  } finally {
    await app.close()
    done()
  }
})

test('登录失败与账号不存在回同一句 401（不做账号枚举）', async () => {
  const done = useTempMeta()
  bootstrapTestSuper()
  const app = await buildApp()
  try {
    const wrongPwd = await loginAs(app, { username: config.initialAdmin.username, password: 'nope-nope' })
    const noSuchUser = await loginAs(app, { username: 'not-a-user', password: 'nope-nope' })
    assert.equal(wrongPwd.statusCode, 401)
    assert.equal(noSuchUser.statusCode, 401)
    assert.equal(
      (wrongPwd.json() as { error: string }).error,
      (noSuchUser.json() as { error: string }).error,
      '两种失败必须同一句文案，否则等于告诉攻击者「这个账号存在」',
    )
  } finally {
    await app.close()
    done()
  }
})

test('密码正确：下发 plib_sid，之后请求就认成这个人', async () => {
  const done = useTempMeta()
  bootstrapTestSuper()
  const app = await buildApp()
  try {
    const login = await loginAs(app, {
      username: config.initialAdmin.username,
      password: TEST_ADMIN_PASSWORD,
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
    const body = me.json() as { user: { username: string } | null }
    assert.equal(body.user?.username, config.initialAdmin.username)
  } finally {
    await app.close()
    done()
  }
})

test('接管需确认：已有会话时登录回 409，force 才挤掉，被挤的那条真的失效', async () => {
  const done = useTempMeta()
  const owner = bootstrapTestSuper()
  // 先造一条「手机」会话，模拟同一账号已经在别处登录
  const phone = issueSession(owner.id, 'iPhone Safari')
  const app = await buildApp()
  const login = (extra: Record<string, unknown> = {}) =>
    loginAs(app, {
      username: config.initialAdmin.username,
      password: TEST_ADMIN_PASSWORD,
      ...extra,
    })
  try {
    // ① 不带 force：密码正确，但先问一句「那台会被挤下去，你确定吗」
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

    // ② 密码错时必须先 401：不能让「409 有人在用」变成「账号存在且在线」的探针
    const wrong = await login({ password: 'nope-nope' })
    assert.equal(wrong.statusCode, 401, '接管判断在验密码之后，错误密码不该看到 409')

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
      payload: { username: config.initialAdmin.username, password: TEST_ADMIN_PASSWORD },
    })
    assert.equal(relogin.statusCode, 200, '同一台设备刷新后重新登录不该收到接管确认')
  } finally {
    await app.close()
    done()
  }
})

test('管理台：普通用户调 /api/users 回 403，超管 200 且能看到所有账号', async () => {
  const done = useTempMeta()
  const owner = bootstrapTestSuper()
  const member = createUser({ username: 'jiaren', password: 'member-pass', nickname: '家人' })
  const app = await buildApp()
  try {
    const memberSession = issueSession(member.id, 'iPad')
    const memberRes = await app.inject({
      method: 'GET',
      url: '/api/users',
      remoteAddress: REMOTE,
      headers: { cookie: `plib_sid=${memberSession.token}` },
    })
    assert.equal(memberRes.statusCode, 403)
    assert.equal((memberRes.json() as { code: string }).code, 'FORBIDDEN')

    const login = await loginAs(app, {
      username: config.initialAdmin.username,
      password: TEST_ADMIN_PASSWORD,
    })
    const ownerRes = await app.inject({
      method: 'GET',
      url: '/api/users',
      remoteAddress: REMOTE,
      headers: { cookie: sidCookie(login.headers)! },
    })
    assert.equal(ownerRes.statusCode, 200)
    const { users } = ownerRes.json() as {
      users: Array<{
        username: string
        nickname: string
        libraryCount: number
        online: boolean
        isSuper: boolean
      }>
    }
    assert.equal(users.length, 2)
    const memberRow = users.find((u) => u.username === 'jiaren')!
    assert.equal(memberRow.nickname, '家人')
    assert.equal(memberRow.isSuper, false, '唯一超管可一眼看出')
    // 「家人」刚被签了会话 → online 为 true，这条断言顺带证明它不是写死的
    assert.equal(memberRow.online, true)
    assert.equal(typeof users[0]!.libraryCount, 'number')
    assert.equal(users.find((u) => u.username === owner.username)!.isSuper, true)
  } finally {
    await app.close()
    done()
  }
})

test('建号：造不出第二个超管，昵称留空用登录账号兜底，密码必填', async () => {
  const done = useTempMeta()
  bootstrapTestSuper()
  const app = await buildApp()
  try {
    const login = await loginAs(app, {
      username: config.initialAdmin.username,
      password: TEST_ADMIN_PASSWORD,
    })
    const cookie = sidCookie(login.headers)!

    // 传 isSuper 也会被 schema 丢掉：建号接口不提供角色入参
    const res = await app.inject({
      method: 'POST',
      url: '/api/users',
      remoteAddress: REMOTE,
      headers: { cookie },
      payload: { username: 'fakeadmin', password: 'test-pass', isSuper: true },
    })
    assert.equal(res.statusCode, 201)
    const created = res.json() as { user: { nickname: string; isSuper: boolean } }
    assert.equal(created.user.isSuper, false, '唯一超管是产品约束，建号接口不提供角色入参')
    assert.equal(created.user.nickname, 'fakeadmin', '昵称留空用登录账号兜底，界面上不出现无名用户')
    assert.equal(findUserByName('fakeadmin')!.is_super, 0)

    // 不传密码 → 400：不存在「无密码账号」这条路
    const noPwd = await app.inject({
      method: 'POST',
      url: '/api/users',
      remoteAddress: REMOTE,
      headers: { cookie },
      payload: { username: 'nopwd' },
    })
    assert.equal(noPwd.statusCode, 400, '密码必填')
    assert.equal(findUserByName('nopwd'), null, '被拒的建号不能落半行')

    // 中文登录账号 → 400：中文属于昵称，不属于登录账号
    const cnName = await app.inject({
      method: 'POST',
      url: '/api/users',
      remoteAddress: REMOTE,
      headers: { cookie },
      payload: { username: '张三', password: 'test-pass' },
    })
    assert.equal(cnName.statusCode, 400)
    assert.match((cnName.json() as { error: string }).error, /字母或数字/)
  } finally {
    await app.close()
    done()
  }
})

test('改自己的密码：要验旧密码，当前会话保留，改完旧密码失效', async () => {
  const done = useTempMeta()
  const owner = bootstrapTestSuper()
  const app = await buildApp()
  try {
    const login = await loginAs(app, {
      username: config.initialAdmin.username,
      password: TEST_ADMIN_PASSWORD,
    })
    const current = sidCookie(login.headers)!

    // 旧密码错 → 400，且什么都不改
    const wrong = await app.inject({
      method: 'POST',
      url: '/api/session/password',
      remoteAddress: REMOTE,
      headers: { cookie: current },
      payload: { currentPassword: 'nope-nope', newPassword: 'new-password' },
    })
    assert.equal(wrong.statusCode, 400)
    assert.equal((wrong.json() as { code: string }).code, 'BAD_PASSWORD')
    assert.equal(listUserSessions(owner.id).length, 1, '验旧密码失败不能动会话')

    const ok = await app.inject({
      method: 'POST',
      url: '/api/session/password',
      remoteAddress: REMOTE,
      headers: { cookie: current },
      payload: { currentPassword: TEST_ADMIN_PASSWORD, newPassword: 'new-password' },
    })
    assert.equal(ok.statusCode, 200)
    const after = ok.json() as { user: { usesInitialPassword: boolean } }
    assert.equal(after.user.usesInitialPassword, false, '改过密码，顶栏提示条不再出现')

    // 当前这条还活着（不能被自己踢出去）
    assert.equal(listUserSessions(owner.id).length, 1)
    const me = await app.inject({
      method: 'GET',
      url: '/api/session',
      remoteAddress: REMOTE,
      headers: { cookie: current },
    })
    assert.ok((me.json() as { user: unknown }).user, '改密码不该把当前这台也踢掉')

    // 旧密码失效、新密码可用（当前会话还在，所以新密码这条要 force 接管）
    assert.equal(
      (await loginAs(app, { username: owner.username, password: TEST_ADMIN_PASSWORD })).statusCode,
      401,
    )
    assert.equal(
      (await loginAs(app, { username: owner.username, password: 'new-password', force: true })).statusCode,
      200,
    )
  } finally {
    await app.close()
    done()
  }
})

test('超管改别人的密码：那个人被强制下线（单会话下「踢下线」的唯一形态）', async () => {
  const done = useTempMeta()
  bootstrapTestSuper()
  const member = createUser({ username: 'jiaren', password: 'member-pass', nickname: '家人' })
  const memberSession = issueSession(member.id, 'iPad')
  const app = await buildApp()
  try {
    const login = await loginAs(app, {
      username: config.initialAdmin.username,
      password: TEST_ADMIN_PASSWORD,
    })
    const cookie = sidCookie(login.headers)!

    const res = await app.inject({
      method: 'PATCH',
      url: `/api/users/${member.id}`,
      remoteAddress: REMOTE,
      headers: { cookie },
      payload: { password: 'member-new-pass' },
    })
    assert.equal(res.statusCode, 200)
    assert.equal(listUserSessions(member.id).length, 0, '被改密码的账号所有会话作废')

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

test('无密码的历史账号：登录回 403 PASSWORD_NOT_SET，不是「密码错」', async () => {
  const done = useTempMeta()
  bootstrapTestSuper()
  // 现在所有写入路径都带密码，这条只能直接插 SQL 造出来——它覆盖的是防御分支
  getMetaDb()
    .prepare(`INSERT INTO users (username, nickname, password_hash, created_at) VALUES (?, ?, NULL, ?)`)
    .run('legacy', '老账号', new Date().toISOString())
  const app = await buildApp()
  try {
    const res = await loginAs(app, { username: 'legacy', password: 'whatever' })
    assert.equal(res.statusCode, 403)
    assert.equal((res.json() as { code: string }).code, 'PASSWORD_NOT_SET')
    assert.equal(sidCookie(res.headers), null)
  } finally {
    await app.close()
    done()
  }
})

test('单会话：连续签发 14 次，表里始终只有最新一条', () => {
  const done = useTempMeta()
  const owner = bootstrapTestSuper()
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
