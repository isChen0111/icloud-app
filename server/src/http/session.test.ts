/**
 * 请求身份钩子测试（阶段 3.5-A 第 5 项）
 *
 * 这一条是整阶段里最容易被「顺手放宽」的地方，所以直接测边界：
 *   ① 本机回环、无 cookie → 自动以 owner 身份签发，并下发 cookie
 *   ② 局域网另一台设备、无 cookie → 什么也没有（currentUser=null，不下发 cookie）
 *   ③ 带着有效 cookie 的远程设备 → 认成该 cookie 的主人（不因「不是本机」而降级）
 *   ④ 死 cookie（伪造/过期）→ currentUser=null，并被清掉
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Fastify from 'fastify'
import { config } from '../config.js'
import { closeMetaDb } from '../db/libraries.js'
import { bootstrapOwner } from '../core/registry/bootstrap.js'
import { issueSession } from '../core/registry/sessions.js'
import { createUser } from '../core/registry/users.js'
import { registerSession } from './session.js'

function useTempMeta(): () => void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sesshook-'))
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
  await registerSession(app)
  app.get('/whoami', async (request) => ({
    user: request.currentUser ? { id: request.currentUser.id, username: request.currentUser.username } : null,
    hasSession: request.currentSessionHash !== null,
  }))
  await app.ready()
  return app
}

/** 从 set-cookie 里取出会话 cookie 的名字（只关心「有没有下发」） */
function sessionCookies(headers: Record<string, unknown>): string[] {
  const raw = headers['set-cookie']
  if (!raw) return []
  const list = Array.isArray(raw) ? raw : [String(raw)]
  return list.filter((line) => line.startsWith('plib_sid='))
}

test('本机回环：无 cookie 自动签成 owner，并下发 HttpOnly cookie', async () => {
  const done = useTempMeta()
  const owner = bootstrapOwner().owner
  const app = await buildApp()
  try {
    const res = await app.inject({ method: 'GET', url: '/whoami', remoteAddress: '127.0.0.1' })
    const body = res.json() as { user: { username: string } | null; hasSession: boolean }
    assert.equal(body.user?.username, owner.username)
    assert.equal(body.hasSession, true)

    const cookies = sessionCookies(res.headers)
    assert.equal(cookies.length, 1, '应下发一条会话 cookie')
    assert.match(cookies[0]!, /HttpOnly/i)
    assert.match(cookies[0]!, /SameSite=Lax/i)
  } finally {
    await app.close()
    done()
  }
})

test('局域网设备：无 cookie 什么也拿不到，且不下发 cookie', async () => {
  const done = useTempMeta()
  bootstrapOwner()
  const app = await buildApp()
  try {
    const res = await app.inject({ method: 'GET', url: '/whoami', remoteAddress: '192.168.1.23' })
    const body = res.json() as { user: null; hasSession: boolean }
    assert.equal(body.user, null)
    assert.equal(body.hasSession, false)
    assert.equal(sessionCookies(res.headers).length, 0, '远程匿名访问不该被自动登录')
  } finally {
    await app.close()
    done()
  }
})

test('远程设备带有效 cookie：认成该 cookie 的主人（不因非本机降级）', async () => {
  const done = useTempMeta()
  bootstrapOwner()
  const guest = createUser({ username: 'guest', role: 'member' })
  const issued = issueSession(guest.id, 'remote')
  const app = await buildApp()
  try {
    const res = await app.inject({
      method: 'GET',
      url: '/whoami',
      remoteAddress: '192.168.1.23',
      cookies: { plib_sid: issued.token },
    })
    const body = res.json() as { user: { username: string } | null; hasSession: boolean }
    assert.equal(body.user?.username, 'guest')
    assert.equal(body.hasSession, true)
  } finally {
    await app.close()
    done()
  }
})

test('死 cookie：currentUser 为 null 且 cookie 被清掉', async () => {
  const done = useTempMeta()
  bootstrapOwner()
  const app = await buildApp()
  try {
    const res = await app.inject({
      method: 'GET',
      url: '/whoami',
      remoteAddress: '192.168.1.23',
      cookies: { plib_sid: 'forged-token-value' },
    })
    const body = res.json() as { user: null; hasSession: boolean }
    assert.equal(body.user, null)
    assert.equal(body.hasSession, false)
    // 清 cookie 的表现是下发一条空值 + 立即过期
    const cleared = sessionCookies(res.headers)
    assert.ok(cleared.length > 0, '无效 cookie 应被清掉')
    assert.match(cleared[0]!, /Expires=Thu, 01 Jan 1970|Max-Age=0/i)
  } finally {
    await app.close()
    done()
  }
})
