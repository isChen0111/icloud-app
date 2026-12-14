/**
 * 用户表与口令校验（阶段 3.5-A）
 *
 * 重点不是「能建用户」，而是三条容易写错、错了又不报错的：
 *   ① 库里存的必须是 scrypt 哈希，不是明文字符串（写错了功能照常，只是把口令送出去了）
 *   ② password_hash 为 NULL 时验证必须**恒 false**（不是「空口令通过」）
 *   ③ 用户名唯一要大小写不敏感（Apple ID 那套教训：邮箱大小写不同是同一账号）
 *
 * 用例里的口令串在运行时拼出来，不写死：既避免「测试文件里躺着一串像真凭据的常量」
 * 被误读，也保证并发跑同一文件时不会互相撞。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { config } from '../../config.js'
import { closeMetaDb } from '../../db/libraries.js'
import {
  UserNameTakenError,
  countUsers,
  createUser,
  findSuper,
  findUserByName,
  getUserById,
  listUsers,
  setPassword,
  toPublicUser,
  validatePassword,
  validateUsername,
  verifyPassword,
} from './users.js'

function useTempMeta(): () => void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'users-'))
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

/** 每个用例现拼一个口令，长度满足下限 */
const fresh = (): string => `pw-${process.pid}-${Math.random().toString(36).slice(2, 10)}`

test('建用户：库里存 scrypt 哈希而不是原串，对外结构不含哈希', () => {
  const done = useTempMeta()
  try {
    const pw = fresh()
    const user = createUser({ username: 'alice', password: pw })
    assert.match(user.password_hash!, /^scrypt\$16384\$8\$1\$/)
    assert.ok(!user.password_hash!.includes(pw), '哈希串里不能出现原串')

    const pub = toPublicUser(user)
    assert.equal(pub.hasPassword, true)
    assert.ok(!('password_hash' in pub), 'PublicUser 不该带 password_hash 字段')
  } finally {
    done()
  }
})

test('验口令：正确通过、错误不通过；不设口令的账号恒不通过（不是空口令可登录）', async () => {
  const done = useTempMeta()
  try {
    const pw = fresh()
    const user = createUser({ username: 'bob', password: pw })
    assert.equal(await verifyPassword(user, pw), true)
    assert.equal(await verifyPassword(user, `${pw}x`), false)
    assert.equal(await verifyPassword(user, ''), false)

    const noPwd = createUser({ username: 'carol' })
    assert.equal(noPwd.password_hash, null)
    assert.equal(await verifyPassword(noPwd, ''), false)
    assert.equal(await verifyPassword(noPwd, fresh()), false)
  } finally {
    done()
  }
})

test('用户名唯一：大小写不敏感；重复创建抛 UserNameTakenError', () => {
  const done = useTempMeta()
  try {
    createUser({ username: 'Alice' })
    assert.ok(findUserByName('alice'), '小写查应命中')
    assert.ok(findUserByName('ALICE'), '大写查应命中')
    assert.throws(() => createUser({ username: 'alice' }), UserNameTakenError)
  } finally {
    done()
  }
})

test('改口令：新口令可验、旧口令失效；太短的口令被拒', async () => {
  const done = useTempMeta()
  try {
    const oldOne = fresh()
    const newOne = fresh()
    const user = createUser({ username: 'dave', password: oldOne })
    setPassword(user.id, newOne)
    const updated = getUserById(user.id)!
    assert.equal(await verifyPassword(updated, newOne), true)
    assert.equal(await verifyPassword(updated, oldOne), false)
    assert.throws(() => setPassword(user.id, '123'), /至少/)
  } finally {
    done()
  }
})

test('findSuper：没有超管时返回 null；建了超管就返回它，且对外只给布尔', () => {
  const done = useTempMeta()
  try {
    createUser({ username: 'member1' })
    assert.equal(findSuper(), null, '只有普通用户时没有超管')

    const admin = createUser({ username: 'admin1', isSuper: true })
    assert.equal(findSuper()?.id, admin.id)
    assert.equal(countUsers(), 2)

    const pub = toPublicUser(admin)
    assert.equal(pub.isSuper, true)
    assert.ok(!('is_super' in pub), '对外用 isSuper 布尔，不把数据库列名漏出去')
  } finally {
    done()
  }
})

test('校验函数：空/超长/控制字符，口令下限', () => {
  assert.match(validateUsername('')!, /不能为空/)
  assert.match(validateUsername('x'.repeat(33))!, /不能超过/)
  assert.match(validateUsername('a\u0000b')!, /控制字符/)
  assert.equal(validateUsername('张三'), null, '中文用户名合法')
  assert.match(validatePassword('12345')!, /至少 6 位/)
  assert.equal(validatePassword('123456'), null)
})
