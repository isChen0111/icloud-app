/**
 * 首启引导测试
 *
 * 这个函数每次启动都跑，出错的后果是「库都在，但一个也进不去」，所以重点验：
 *   ① 空白安装等待用户显式完成首次设置
 *   ② 首次设置只创建一个自设密码的超管
 *   ③ 唯一超管：部分唯一索引兜底，第二个超管建不出来
 *   ④ 异常态修复：users 有数据但没有超管 → 把最早的账号升上来
 *   ⑤ 库归属必填：v5 之后 owner_user_id 不能为空
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { config } from '../../config.js'
import { closeMetaDb, getMetaDb } from '../../db/libraries.js'
import { bootstrapSuper, createInitialSuper, InitialSetupCompleteError } from './bootstrap.js'
import { SuperAdminExistsError, countUsers, createUser, findSuper, listUsers } from './users.js'

function useTempMeta(): () => void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'boot-'))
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

/** 直接插一行注册表（不走 createLibrary：那个会往真实 PhotoLib 目录写目录） */
function insertLibrary(name: string, ownerUserId: number): number {
  const info = getMetaDb()
    .prepare(
      `INSERT INTO libraries (name, library_root, cache_dir, cookie_dir, created_at, active, owner_user_id)
       VALUES (?, ?, ?, ?, ?, 0, ?)`,
    )
    .run(name, `/p/${name}`, `/c/${name}`, `/c/${name}/cookies`, new Date().toISOString(), ownerUserId)
  return info.lastInsertRowid as number
}

test('首启：无用户时等待首次设置；已有用户时启动保持幂等', () => {
  const done = useTempMeta()
  try {
    const first = bootstrapSuper()
    assert.equal(first.setupRequired, true)
    assert.equal(first.superUser, null)
    assert.equal(countUsers(), 0)

    const owner = createInitialSuper({
      username: config.initialAdmin.username,
      nickname: config.initialAdmin.nickname,
      password: 'test-admin-password',
    })
    const second = bootstrapSuper()
    assert.equal(second.setupRequired, false)
    assert.equal(second.superUser?.id, owner.id)
    assert.equal(countUsers(), 1, '启动不应重复创建账号')
  } finally {
    done()
  }
})

test('首次设置只允许创建一次超管', () => {
  const done = useTempMeta()
  try {
    const owner = createInitialSuper({
      username: config.initialAdmin.username,
      nickname: config.initialAdmin.nickname,
      password: 'test-admin-password',
    })
    assert.equal(owner.is_super, 1)
    assert.equal(owner.password_is_default, 0)
    assert.throws(
      () =>
        createInitialSuper({
          username: 'second',
          nickname: '第二管理员',
          password: 'another-test-password',
        }),
      InitialSetupCompleteError,
    )
    assert.equal(countUsers(), 1)
  } finally {
    done()
  }
})

test('唯一超管：已有超管时再建第二个会被索引拦下', () => {
  const done = useTempMeta()
  try {
    createInitialSuper({
      username: config.initialAdmin.username,
      nickname: config.initialAdmin.nickname,
      password: 'test-admin-password',
    })
    assert.throws(
      () => createUser({ username: 'another', password: 'test-pass', isSuper: true }),
      SuperAdminExistsError,
      '第二个超管必须被拒，否则「谁是管理员」就不确定了',
    )
    assert.equal(listUsers().filter((u) => u.is_super === 1).length, 1)
  } finally {
    done()
  }
})

test('异常态：users 有数据但没有超管 → 提升最早的账号', () => {
  const done = useTempMeta()
  try {
    createUser({ username: 'early', password: 'test-pass' })
    createUser({ username: 'later', password: 'test-pass' })
    assert.equal(findSuper(), null)

    const result = bootstrapSuper()
    assert.equal(result.setupRequired, false)
    assert.equal(result.superUser?.username, 'early')
    assert.deepEqual(
      listUsers().map((u) => [u.username, u.is_super]),
      [
        ['early', 1],
        ['later', 0],
      ],
    )
  } finally {
    done()
  }
})

test('库归属必填：owner_user_id 不能再空着', () => {
  const done = useTempMeta()
  try {
    const superUser = createInitialSuper({
      username: config.initialAdmin.username,
      nickname: config.initialAdmin.nickname,
      password: 'test-admin-password',
    })
    insertLibrary('我的相册', superUser.id)
    assert.throws(
      () =>
        getMetaDb()
          .prepare(
            `INSERT INTO libraries (name, library_root, cache_dir, cookie_dir, created_at, active, owner_user_id)
             VALUES ('无主库', '/p/x', '/c/x', '/c/x/cookies', ?, 0, NULL)`,
          )
          .run(new Date().toISOString()),
      /NOT NULL/,
      '「先建无主库、下次启动再认领」这条路已经不存在了',
    )
  } finally {
    done()
  }
})
