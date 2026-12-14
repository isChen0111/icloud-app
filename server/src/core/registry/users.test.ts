/**
 * 用户表与密码校验
 *
 * 重点不是「能建用户」，而是几条容易写错、错了又不报错的：
 *   ① 库里存的必须是 scrypt 哈希，不是明文字符串（写错了功能照常，只是把密码送出去了）
 *   ② 所有账号都带密码，「无密码账号」不再是一条合法路径
 *   ③ 登录账号唯一要大小写不敏感（Apple ID 那套教训：大小写不同是同一账号）
 *   ④ 登录账号只允许字母数字，昵称允许中文——两条规则不能混用
 *
 * 用例里的密码串在运行时拼出来，不写死：既避免「测试文件里躺着一串像真凭据的常量」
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
  setPassword,
  toPublicUser,
  validateNickname,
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

/** 每个用例现拼一个密码，长度满足下限 */
const fresh = (): string => `pw-${process.pid}-${Math.random().toString(36).slice(2, 10)}`

test('建用户：库里存 scrypt 哈希而不是原串，对外结构不含哈希', () => {
  const done = useTempMeta()
  try {
    const pw = fresh()
    const user = createUser({ username: 'alice', password: pw, nickname: '爱丽丝' })
    assert.match(user.password_hash!, /^scrypt\$16384\$8\$1\$/)
    assert.ok(!user.password_hash!.includes(pw), '哈希串里不能出现原串')
    assert.equal(user.nickname, '爱丽丝')

    const pub = toPublicUser(user)
    assert.equal(pub.nickname, '爱丽丝')
    assert.equal(pub.usesInitialPassword, false)
    assert.ok(!('password_hash' in pub), 'PublicUser 不该带 password_hash 字段')
    assert.ok(!('password' in pub), 'PublicUser 不该带任何密码字段')
  } finally {
    done()
  }
})

test('验密码：正确通过、错误不通过；空密码在写入时就被拒', async () => {
  const done = useTempMeta()
  try {
    const pw = fresh()
    const user = createUser({ username: 'bob', password: pw })
    assert.equal(await verifyPassword(user, pw), true)
    assert.equal(await verifyPassword(user, `${pw}x`), false)
    assert.equal(await verifyPassword(user, ''), false)

    // 「无密码账号」这条路径已经不存在：空串在 validatePassword 就过不去
    assert.throws(() => createUser({ username: 'carol', password: '' }), /至少/)
  } finally {
    done()
  }
})

test('登录账号唯一：大小写不敏感；重复创建抛 UserNameTakenError', () => {
  const done = useTempMeta()
  try {
    createUser({ username: 'Alice', password: 'test-pass' })
    assert.ok(findUserByName('alice'), '小写查应命中')
    assert.ok(findUserByName('ALICE'), '大写查应命中')
    assert.throws(() => createUser({ username: 'alice', password: 'test-pass' }), UserNameTakenError)
  } finally {
    done()
  }
})

test('改密码：新密码可验、旧密码失效；太短的被拒；改完不再是「初始密码」', async () => {
  const done = useTempMeta()
  try {
    const oldOne = fresh()
    const newOne = fresh()
    const user = createUser({ username: 'dave', password: oldOne, passwordIsDefault: true })
    assert.equal(user.password_is_default, 1)

    setPassword(user.id, newOne)
    const updated = getUserById(user.id)!
    assert.equal(await verifyPassword(updated, newOne), true)
    assert.equal(await verifyPassword(updated, oldOne), false)
    assert.equal(updated.password_is_default, 0, '改过密码就不该再提示「正在用初始密码」')
    assert.equal(toPublicUser(updated).usesInitialPassword, false)
    assert.throws(() => setPassword(user.id, '123'), /至少/)
  } finally {
    done()
  }
})

test('findSuper：没有超管时返回 null；建了超管就返回它，且对外只给布尔', () => {
  const done = useTempMeta()
  try {
    createUser({ username: 'member1', password: 'test-pass' })
    assert.equal(findSuper(), null, '只有普通用户时没有超管')

    const admin = createUser({ username: 'admin1', password: 'test-pass', isSuper: true })
    assert.equal(findSuper()?.id, admin.id)
    assert.equal(countUsers(), 2)

    const pub = toPublicUser(admin)
    assert.equal(pub.isSuper, true)
    assert.ok(!('is_super' in pub), '对外用 isSuper 布尔，不把数据库列名漏出去')
  } finally {
    done()
  }
})

test('登录账号：只允许字母数字 2–20 位（中文不合法，中文是昵称的事）', () => {
  assert.match(validateUsername('')!, /至少 2 位/)
  assert.match(validateUsername('a')!, /至少 2 位/)
  assert.match(validateUsername('x'.repeat(21))!, /不能超过 20 位/)
  assert.match(validateUsername('张三')!, /只能用字母或数字/)
  assert.match(validateUsername('a_b')!, /只能用字母或数字/)
  assert.match(validateUsername('a b')!, /只能用字母或数字/)
  assert.equal(validateUsername('owner'), null)
  assert.equal(validateUsername('chen0111'), null)
})

test('昵称：中英文数字 1–16 字；空格与符号不合法', () => {
  assert.match(validateNickname('')!, /不能为空/)
  assert.match(validateNickname('x'.repeat(17))!, /不能超过 16 个字/)
  assert.match(validateNickname('张三 李四')!, /只能用中文、字母或数字/)
  assert.match(validateNickname('小明!')!, /只能用中文、字母或数字/)
  assert.equal(validateNickname('张三'), null)
  assert.equal(validateNickname('Chen01'), null)
})

test('密码：6–64 位且不含空格；不限制字符种类', () => {
  assert.match(validatePassword('12345')!, /至少 6 位/)
  assert.match(validatePassword('a'.repeat(65))!, /不能超过 64 位/)
  assert.match(validatePassword('123 456')!, /不能包含空格/)
  assert.equal(validatePassword('123456'), null)
  assert.equal(validatePassword('123456'), null)
  assert.equal(validatePassword('中文密码也可以'), null, '不做字符种类强制')
})
