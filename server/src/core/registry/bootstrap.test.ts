/**
 * 首启引导测试（阶段 3.5-A）
 *
 * 这个函数每次启动都跑，出错的后果是「库都在，但一个也进不去」，所以重点验：
 *   ① 幂等：第二次启动不再建用户、不重复认领
 *   ② 老库认领：owner_user_id 置上、library_members 同步写（少一条 = 看不见自己的库）
 *   ③ 同名兜底：认领时撞上 UNIQUE(owner, name) 要改名而不是整批失败
 *   ④ 异常态修复：users 有数据但没有 owner → 提升最早的账号
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { config } from '../../config.js'
import { closeMetaDb, getMetaDb } from '../../db/libraries.js'
import { bootstrapOwner } from './bootstrap.js'
import { addMember, listMembers, listLibraryIdsForUser, removeMember } from './members.js'
import { createUser, countUsers, findOwner, listUsers } from './users.js'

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
function insertLibrary(name: string, ownerUserId: number | null): number {
  const info = getMetaDb()
    .prepare(
      `INSERT INTO libraries (name, library_root, cache_dir, cookie_dir, created_at, active, owner_user_id)
       VALUES (?, ?, ?, ?, ?, 0, ?)`,
    )
    .run(name, `/p/${name}`, `/c/${name}`, `/c/${name}/cookies`, new Date().toISOString(), ownerUserId)
  return info.lastInsertRowid as number
}

test('首启：无用户 → 建出 owner（不设口令），第二次启动不再建', () => {
  const done = useTempMeta()
  try {
    const first = bootstrapOwner()
    assert.equal(first.createdOwner, true)
    assert.equal(first.owner.username, 'owner')
    assert.equal(first.owner.role, 'owner')
    assert.equal(first.owner.password_hash, null, '首启不设口令：本机回环自动登录')
    assert.equal(countUsers(), 1)

    const second = bootstrapOwner()
    assert.equal(second.createdOwner, false)
    assert.equal(second.owner.id, first.owner.id)
    assert.equal(countUsers(), 1, '幂等：不能建出第二个 owner')
  } finally {
    done()
  }
})

test('老库认领：owner_user_id 置上，library_members 写 owner 行', () => {
  const done = useTempMeta()
  try {
    const a = insertLibrary('我的相册', null)
    const b = insertLibrary('旧相册', null)

    const result = bootstrapOwner()
    assert.equal(result.adopted, 2)

    const rows = getMetaDb().prepare(`SELECT id, owner_user_id FROM libraries ORDER BY id`).all() as {
      id: number
      owner_user_id: number | null
    }[]
    assert.deepEqual(
      rows.map((r) => r.owner_user_id),
      [result.owner.id, result.owner.id],
    )
    assert.deepEqual(listLibraryIdsForUser(result.owner.id), [a, b])

    const members = listMembers(a)
    assert.equal(members.length, 1)
    assert.equal(members[0]!.role, 'owner')
    assert.equal(members[0]!.user_id, result.owner.id)

    // 再跑一次：没人可认领
    assert.equal(bootstrapOwner().adopted, 0)
  } finally {
    done()
  }
})

test('认领时同名：改名「原名 (2)」而不是整批失败', () => {
  const done = useTempMeta()
  try {
    // 无主库不受 UNIQUE(owner, name) 约束（NULL 互不相等），可以造出同名
    insertLibrary('同名库', null)
    insertLibrary('同名库', null)

    const result = bootstrapOwner()
    assert.equal(result.adopted, 2)
    const names = (getMetaDb().prepare(`SELECT name FROM libraries ORDER BY id`).all() as { name: string }[]).map(
      (r) => r.name,
    )
    assert.equal(new Set(names).size, 2, '认领后同属下不能重名')
    assert.ok(names.includes('同名库'))
    assert.ok(names.some((n) => n.startsWith('同名库 (')))
  } finally {
    done()
  }
})

test('异常态：users 有数据但没有 owner → 提升最早的账号', () => {
  const done = useTempMeta()
  try {
    createUser({ username: 'early', role: 'member' })
    createUser({ username: 'later', role: 'member' })
    assert.equal(findOwner(), null)

    const result = bootstrapOwner()
    assert.equal(result.createdOwner, false)
    assert.equal(result.owner.username, 'early')
    assert.equal(result.owner.role, 'owner')
    assert.deepEqual(
      listUsers().map((u) => [u.username, u.role]),
      [
        ['early', 'owner'],
        ['later', 'member'],
      ],
    )
  } finally {
    done()
  }
})

test('成员表：加/改/删，角色变更不动 created_at', () => {
  const done = useTempMeta()
  try {
    const owner = bootstrapOwner().owner
    const guest = createUser({ username: 'guest', role: 'member' })
    const lib = insertLibrary('共享库', owner.id)

    addMember(lib, guest.id, 'member')
    const first = listMembers(lib).find((m) => m.user_id === guest.id)!
    assert.equal(first.role, 'member')

    addMember(lib, guest.id, 'owner') // UPSERT 改角色
    const upgraded = listMembers(lib).find((m) => m.user_id === guest.id)!
    assert.equal(upgraded.role, 'owner')
    assert.equal(upgraded.created_at, first.created_at, '角色变更不该刷新 created_at')

    removeMember(lib, guest.id)
    assert.deepEqual(listLibraryIdsForUser(guest.id), [])
  } finally {
    done()
  }
})
