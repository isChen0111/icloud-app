/**
 * 库名校验单元测试（审查 P3c：INVALID_DIR_CHARS 去 /g 消除 .test() 状态性）。
 *
 * 旧实现正则为 /[\\/:*?"<>|]/g：带 /g 的 .test() 会记住 lastIndex，
 * 第一次命中非法字符后 lastIndex 停在匹配末尾，第二次对合法名调用时从该位置
 * 继续搜索 → 合法名被误判/漏判。修复为不带 /g 后校验无状态。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  AccountTakenError,
  closeMetaDb,
  ensureDirs,
  findLibraryByAccount,
  getMetaDb,
  normalizeAppleAccount,
  updateLibraryAuth,
  validateLibraryName,
} from './libraries.js'
import { config } from '../config.js'

const ILLEGAL_CHARS = ['\\', '/', ':', '*', '?', '"', '<', '>', '|']

test('validateLibraryName：空/空白 → 报错', () => {
  assert.equal(validateLibraryName(''), '库名不能为空')
  assert.equal(validateLibraryName('   '), '库名不能为空')
  assert.equal(validateLibraryName('\t'), '库名不能为空')
})

test('validateLibraryName：超过 32 字符 → 报错', () => {
  assert.equal(validateLibraryName('a'.repeat(33)), '库名不能超过 32 个字符')
  // 32 字符为合法边界
  assert.equal(validateLibraryName('a'.repeat(32)), null)
})

test('validateLibraryName：路径非法字符 → 报错', () => {
  for (const ch of ILLEGAL_CHARS) {
    assert.equal(
      validateLibraryName(`库${ch}名`),
      '库名不能包含 \\ / : * ? " < > | 字符',
      `非法字符应被拦截: ${ch}`,
    )
  }
})

test('validateLibraryName：合法库名（含中文/空格/数字/连字符）→ null', () => {
  assert.equal(validateLibraryName('我的相册'), null)
  assert.equal(validateLibraryName('  My Photos 2026  '), null)
  assert.equal(validateLibraryName('home-lib_1'), null)
})

test('validateLibraryName：/g 状态性回归（P3c）——非法字符判定后再次校验合法名不得误判', () => {
  // 先命中一次非法字符（旧实现会把 lastIndex 停在匹配末尾）
  assert.equal(validateLibraryName('坏:名'), '库名不能包含 \\ / : * ? " < > | 字符')
  // 紧接着校验合法名：修复前 .test() 从 lastIndex 继续 → 可能误报/漏报
  assert.equal(validateLibraryName('好名'), null)
  // 多轮交替验证，防止 lastIndex 残留
  for (let i = 0; i < 3; i++) {
    assert.equal(validateLibraryName(`good-lib-${i}`), null)
  }
  // 再对所有非法字符重复"非法→合法"相邻调用
  for (const ch of ILLEGAL_CHARS) {
    assert.equal(validateLibraryName(`x${ch}y`), '库名不能包含 \\ / : * ? " < > | 字符')
    assert.equal(validateLibraryName('clean-name'), null, `相邻合法校验不得受 ${ch} 影响`)
  }
})

/**
 * 建库预建目录（2026-10-28）：建库时把照片根 / 缓存 / cookies 三层目录真的建出来，
 * 否则设置中心展示的三个路径全是「不存在的目录」，容易被误认为建库失败。
 */
test('ensureDirs：多层嵌套一次建出（含中间父目录）', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lib-dirs-'))
  try {
    const photos = path.join(root, 'PhotoLib', 'lib9')
    const cache = path.join(root, 'cache', 'lib9')
    const cookies = path.join(cache, 'cookies')
    // 三个目录共享未知父级，recursive:true 应一次建出全部
    assert.deepEqual(ensureDirs([photos, cache, cookies]), [], '全部目录应创建成功')
    for (const dir of [photos, cache, cookies]) {
      assert.ok(fs.statSync(dir).isDirectory(), `${dir} 应已创建为目录`)
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('ensureDirs：幂等——目录已存在时重复调用不报错', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lib-dirs-'))
  try {
    const target = path.join(root, 'cache', 'lib9', 'cookies')
    assert.deepEqual(ensureDirs([target]), [])
    // 第二次调用（目录已存在）仍应返回成功，不抛 EEXIST
    assert.deepEqual(ensureDirs([target]), [])
    assert.ok(fs.statSync(target).isDirectory())
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('ensureDirs：父级路径是文件时记入失败列表且不抛错', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lib-dirs-'))
  try {
    // 造一个同名「文件」挡在父级位置，mkdir 其子路径必然失败（ENOTDIR/EEXIST）
    const blocker = path.join(root, 'blocker')
    fs.writeFileSync(blocker, 'x')
    const bad = path.join(blocker, 'sub')
    const ok = path.join(root, 'fine')
    const failed = ensureDirs([bad, ok])
    assert.deepEqual(failed, [bad], '只应返回失败的那个路径')
    assert.ok(fs.statSync(ok).isDirectory(), '同一批次里的正常目录仍应被创建')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('normalizeAppleAccount：手机号只保留数字，邮箱只去首尾空格', () => {
  assert.equal(normalizeAppleAccount(' 8613383818925 '), '8613383818925')
  assert.equal(normalizeAppleAccount('+86 138-0013-8000'), '8613800138000')
  assert.equal(normalizeAppleAccount('+86 (138) 0013 8000'), '8613800138000')
  assert.equal(normalizeAppleAccount('（+86）138 0013 8000'), '8613800138000')
  assert.equal(normalizeAppleAccount('  A@Example.com  '), 'A@Example.com')
  assert.equal(normalizeAppleAccount('abc'), '', '既无 @ 又无数字的输入归一化后为空，由路由拒绝')
})

/**
 * D-3：一个 Apple ID 只能绑一个库，**全库范围校验**。
 *
 * 为什么这条必须硬拦：两个库指向同一个云端资产。库 A 删掉云端原片后，库 B 的副本
 * 变成「云端已不存在、本地还在」，下次在 B 跑对齐检查会被列为可清理 —— 用户一确认，
 * B 那份也没了。多用户下损失还会落在别人身上。
 *
 * 这里直接往 meta.db 插行、不走 createLibrary：后者会真的创建 PhotoLib/lib<id>
 * 目录，测试不该在仓库里留垃圾。
 */
test('updateLibraryAuth：同账号绑第二个库 → AccountTakenError（大小写不同、手机号分隔格式不同也算同一个）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meta-acct-'))
  // getMetaDb 是懒加载 + 模块级缓存：先关掉可能已有的连接，再改路径，最后才开会生效。
  // 只改路径不关闭是错的——_meta 已被缓存时，getMetaDb() 会直接返回**旧的**那个库
  // （2026-12-13 实测：正是这一步让全量测试跑到了真实 meta.db 上，见 libraries.ts 的守卫）
  const original = config.metaDbPath
  closeMetaDb()
  config.metaDbPath = path.join(dir, 'meta.db')
  const meta = getMetaDb()
  const ts = '2026-12-13T00:00:00.000Z'
  // v5 之后 owner_user_id 是 NOT NULL：先落一个用户，库才有地方挂
  meta.prepare(`INSERT INTO users (id, username, is_super, created_at) VALUES (1, 'u', 1, ?)`).run(ts)
  const ins = meta.prepare(
    `INSERT INTO libraries (id, name, library_root, cache_dir, cookie_dir, account, created_at, owner_user_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  ins.run(1, '库A', '/a/photos', '/a/cache', '/a/cache/cookies', 'a@example.com', ts, 1)
  ins.run(2, '库B', '/b/photos', '/b/cache', '/b/cache/cookies', null, ts, 1)
  ins.run(3, '库C', '/c/photos', '/c/cache', '/c/cache/cookies', '+8613800138000', ts, 1)

  // 大小写不同 = 同一个账号（Apple ID 是邮箱，本身大小写不敏感）
  assert.throws(
    () => updateLibraryAuth(2, { account: 'A@Example.com' }),
    (err: unknown) => err instanceof AccountTakenError && /已绑定到库「库A」/.test((err as Error).message),
    '同账号绑第二个库必须被拒，且报错要点名占用它的库',
  )

  // 只有状态变更（不带 account）不受这条约束——同步到期、认证成功都会走这条路径
  updateLibraryAuth(2, { auth_status: 'expired' })
  // 自己重复写自己的账号不算冲突（刷新链接时会带同一个账号）
  updateLibraryAuth(1, { account: 'a@example.com' })
  // 换一个没被占用的账号正常
  updateLibraryAuth(2, { account: 'b@example.com' })

  assert.equal(findLibraryByAccount('b@example.com')?.name, '库B')
  assert.equal(findLibraryByAccount('B@EXAMPLE.COM')?.id, 2, '查找同样大小写不敏感')
  assert.equal(findLibraryByAccount('b@example.com', 2), undefined, 'excludeId 排除自身')
  assert.equal(findLibraryByAccount('nobody@example.com'), undefined)

  // 手机号账号：忽略 +、空格、连字符和括号等格式差异，统一按纯数字视为同一个账号
  assert.equal(findLibraryByAccount('8613800138000')?.id, 3, '不带 + 号的实测格式也能找到旧占用记录')
  assert.equal(findLibraryByAccount('+86 138-0013-8000')?.id, 3, '手机号分隔格式不同也能找到占用库')
  assert.throws(
    () => updateLibraryAuth(2, { account: '+86 (138) 0013 8000' }),
    (err: unknown) => err instanceof AccountTakenError && /已绑定到库「库C」/.test((err as Error).message),
    '同一手机号换分隔格式也不能绑到第二个库',
  )
  // 保存时也归一化：旧记录带 + 号，更新自己后落库为纯数字
  updateLibraryAuth(3, { account: '+86 (138) 0013 8000' })
  assert.equal(
    (meta.prepare(`SELECT account FROM libraries WHERE id = 3`).get() as { account: string }).account,
    '8613800138000',
    '手机号写入 meta.db 前应去掉 + 号、空格、连字符和括号',
  )

  // 收尾：关连接 + 还原路径（否则同一进程里后面的用例会继承这个临时路径）
  closeMetaDb()
  config.metaDbPath = original
  try {
    fs.rmSync(dir, { recursive: true, force: true })
  } catch {
    // Windows 偶发占用，交给系统清理
  }
})
