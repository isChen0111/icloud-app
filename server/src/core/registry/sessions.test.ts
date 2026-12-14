/**
 * 会话表测试（阶段 3.5-A）
 *
 * 重点四条：
 *   ① 库里存的是 token 的摘要，明文只在签发返回值里出现一次
 *   ② 过期 / 被踢 / 用户已删 → 解析为 null，并顺手清掉残留行
 *   ③ 踢「其他设备」时保留当前这一条（否则改设置会把自己踢下线）
 *   ④ last_seen_at 有节流，不能让照片墙的几十个请求都写一次盘
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { config } from '../../config.js'
import { closeMetaDb, getMetaDb } from '../../db/libraries.js'
import { createUser, deleteUser } from './users.js'
import {
  activeSessionOf,
  hashToken,
  issueSession,
  listUserSessions,
  purgeExpiredSessions,
  resolveSession,
  revokeSession,
  revokeUserSessions,
  touchSession,
} from './sessions.js'

function useTempMeta(): () => void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-'))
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

test('签发与解析：明文只回给调用方，库里存哈希', () => {
  const done = useTempMeta()
  try {
    const user = createUser({ username: 'alice', password: 'test-pass' })
    const issued = issueSession(user.id, 'test-agent')
    assert.ok(issued.token.length >= 32)
    assert.ok(issued.expiresAt.getTime() > Date.now())

    const row = getMetaDb().prepare(`SELECT token_hash FROM sessions`).get() as { token_hash: string }
    assert.equal(row.token_hash, hashToken(issued.token))
    assert.notEqual(row.token_hash, issued.token, '库里不能出现明文 token')

    const resolved = resolveSession(issued.token)
    assert.equal(resolved?.user.id, user.id)
    assert.equal(resolved?.session.user_agent, 'test-agent')

    assert.equal(resolveSession('not-a-real-token'), null)
    assert.equal(resolveSession(undefined), null)
  } finally {
    done()
  }
})

test('登出：作废后解析为 null；重复登出不报错', () => {
  const done = useTempMeta()
  try {
    const user = createUser({ username: 'bob', password: 'test-pass' })
    const issued = issueSession(user.id)
    assert.ok(resolveSession(issued.token))
    revokeSession(issued.token)
    assert.equal(resolveSession(issued.token), null)
    revokeSession(issued.token) // 幂等
  } finally {
    done()
  }
})

test('过期：解析为 null 并清掉该行（不留死会话在表里）', () => {
  const done = useTempMeta()
  try {
    const user = createUser({ username: 'carol', password: 'test-pass' })
    const issued = issueSession(user.id)
    // 直接把过期时间改到过去，模拟 30 天后
    getMetaDb()
      .prepare(`UPDATE sessions SET expires_at = ? WHERE token_hash = ?`)
      .run(new Date(Date.now() - 1000).toISOString(), hashToken(issued.token))

    assert.equal(resolveSession(issued.token), null)
    const left = getMetaDb().prepare(`SELECT COUNT(*) AS n FROM sessions`).get() as { n: number }
    assert.equal(left.n, 0, '过期行应被顺手删掉')
  } finally {
    done()
  }
})

test('清过期：purgeExpiredSessions 只删过期的，不碰有效会话', () => {
  const done = useTempMeta()
  try {
    const user = createUser({ username: 'dave', password: 'test-pass' })
    const issued = issueSession(user.id)
    getMetaDb()
      .prepare(`UPDATE sessions SET expires_at = ? WHERE token_hash = ?`)
      .run(new Date(Date.now() - 1000).toISOString(), hashToken(issued.token))
    assert.equal(purgeExpiredSessions(), 1)

    // 再签一条有效的：purge 不该动它
    const alive = issueSession(user.id)
    assert.equal(purgeExpiredSessions(), 0)
    assert.ok(resolveSession(alive.token))
  } finally {
    done()
  }
})

test('单会话：签发新会话即顶替旧的，旧 token 立刻失效', () => {
  const done = useTempMeta()
  try {
    const user = createUser({ username: 'erin', password: 'test-pass' })
    const phone = issueSession(user.id, 'phone')
    assert.equal(activeSessionOf(user.id)?.user_agent, 'phone')

    const desktop = issueSession(user.id, 'desktop')
    assert.equal(resolveSession(phone.token), null, '旧设备的 token 必须当场失效')
    assert.ok(resolveSession(desktop.token))
    assert.equal(listUserSessions(user.id).length, 1, '任何时刻只有一条会话')

    // revokeUserSessions 仍然可用：改密码、超管强制下线都走它
    assert.equal(revokeUserSessions(user.id), 1)
    assert.deepEqual(listUserSessions(user.id), [])
    assert.equal(activeSessionOf(user.id), null)
  } finally {
    done()
  }
})

test('用户被删：其会话立即失效（不依赖外键是否开启）', () => {
  const done = useTempMeta()
  try {
    const user = createUser({ username: 'frank', password: 'test-pass' })
    const issued = issueSession(user.id)
    deleteUser(user.id)
    assert.equal(resolveSession(issued.token), null)
  } finally {
    done()
  }
})

test('last_seen 节流：5 分钟内重复访问不写盘', () => {
  const done = useTempMeta()
  try {
    const user = createUser({ username: 'gina', password: 'test-pass' })
    const issued = issueSession(user.id)
    const hash = hashToken(issued.token)
    const before = (
      getMetaDb().prepare(`SELECT last_seen_at FROM sessions`).get() as { last_seen_at: string }
    ).last_seen_at

    touchSession(hash, before) // 刚访问过 → 不写
    const after = (getMetaDb().prepare(`SELECT last_seen_at FROM sessions`).get() as { last_seen_at: string })
      .last_seen_at
    assert.equal(after, before)

    // 十分钟前访问过 → 写
    const stale = new Date(Date.now() - 10 * 60 * 1000).toISOString()
    touchSession(hash, stale)
    const touched = (
      getMetaDb().prepare(`SELECT last_seen_at FROM sessions`).get() as { last_seen_at: string }
    ).last_seen_at
    assert.ok(touched > stale)
  } finally {
    done()
  }
})
