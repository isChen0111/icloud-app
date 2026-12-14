/**
 * 超管密码重置（离线后路）
 *
 * 用法：
 *   npm run admin:reset                    # 给当前超管随机一个新密码并打印
 *   npm run admin:reset -- --password 你的密码
 *   npm run admin:reset -- --username chen --password 你的密码   # 换人当超管
 *   npm run admin:reset -- --password 123456 --nickname 管理员    # 顺便改用户名（昵称）
 *
 * 为什么必须有这个东西：超管忘了密码就等于这个家谁也进不去——而且没有任何界面能救，
 * 因为进不了界面。「不可删除的唯一超管」只有在存在一条离线后路时才算真的成立。
 *
 * 为什么是 CLI 而不是接口：接口需要「已经登录的超管」来调，而这里要救的恰恰是
 * 「没有超管能登录」。任何放在 HTTP 上的重置入口都会变成第二个后门。
 *
 * 先停后端再跑：meta.db 是 WAL 模式，两边同时写虽然不会坏，但进程里的连接
 * 不会看到这里刚写的密码，重启后才有确定行为。
 */
import crypto from 'node:crypto'
import { config } from '../config.js'
import { getMetaDb, closeMetaDb } from '../db/libraries.js'
import {
  findSuper,
  findUserByName,
  getUserById,
  listUsers,
  promoteToSuper,
  setPassword,
  updateUser,
  validatePassword,
} from '../core/registry/users.js'
import { revokeUserSessions } from '../core/registry/sessions.js'

/** 生成密码用的字符集：去掉 0/O、1/l/I 这类看错的组合，让人能照着屏幕念 */
const SAFE_ALPHABET = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789'

function randomPassword(length = 12): string {
  let out = ''
  for (let i = 0; i < length; i += 1) out += SAFE_ALPHABET[crypto.randomInt(SAFE_ALPHABET.length)]
  return out
}

function argValue(flag: string): string | null {
  const index = process.argv.indexOf(flag)
  if (index === -1) return null
  const value = process.argv[index + 1]
  if (!value || value.startsWith('--')) return null
  return value
}

function fail(message: string): never {
  console.error(`\n✗ ${message}\n`)
  closeMetaDb()
  process.exit(1)
}

function main(): void {
  // 打开即跑迁移：允许在「应用从没启动过」的机器上直接用它（否则表还不存在）
  const db = getMetaDb()
  const users = listUsers()
  if (users.length === 0) {
    fail('这个库里还没有任何账号。先启动一次应用（它会按配置建出管理员），再来重置。')
  }

  const wanted = argValue('--username')
  let target = wanted ? findUserByName(wanted) : findSuper()
  if (!target && !wanted) {
    // 没有超管（库被外部工具改坏）：按启动时的同一条规则，升最早那个
    target = users[0]!
    console.log(`! 没有超管，按「id 最小」把「${target.username}」升为超管`)
  }
  if (!target)
    fail(`没有找到登录账号「${wanted}」的账号。现有账号：${users.map((u) => u.username).join('、')}`)

  const currentSuper = findSuper()
  if (currentSuper && currentSuper.id !== target.id) {
    console.log(`! 换超管：「${currentSuper.username}」将降为普通用户，「${target.username}」成为唯一超管`)
  }

  const password = argValue('--password') ?? randomPassword()
  const invalid = validatePassword(password)
  if (invalid) fail(`密码不合格：${invalid}`)

  const nickname = argValue('--nickname')

  // 一个事务里做完：降旧超管 → 升新超管 → 改昵称 → 写密码。
  // 顺序不能反：`idx_users_single_super` 是部分唯一索引，先升后降中间态就会撞索引。
  //
  // 「是不是初始密码」按**值**判，而不是一律写 false：人工重置成配置里那个公开的默认值
  // （`npm run admin:reset -- --password 123456`）时，顶栏那条「建议修改」必须继续出现。
  // 曾经写死 false，结果是把密码重置成默认值反而不提醒，正好漏在最该提醒的情况上。
  const isDefault = password === config.initialAdmin.password
  db.transaction(() => {
    if (currentSuper && currentSuper.id !== target!.id) {
      db.prepare(`UPDATE users SET is_super = 0 WHERE id = ?`).run(currentSuper.id)
    }
    if (!currentSuper || currentSuper.id !== target!.id) promoteToSuper(target!.id)
    if (nickname) updateUser(target!.id, { nickname })
    setPassword(target!.id, password, isDefault)
  })()

  // 密码换了，旧会话必须一起作废：否则「重置」对已经登录着的设备毫无作用
  const revoked = revokeUserSessions(target.id)

  const updated = getUserById(target.id)!
  console.log(`\n✓ 超管密码已重置`)
  console.log(`  登录账号：${updated.username}`)
  console.log(`  用户名：  ${updated.nickname ?? updated.username}`)
  console.log(`  密码：    ${password}`)
  if (argValue('--password') === null) {
    console.log(`  （密码是随机生成的，登录后可到右上角用户菜单里改掉）`)
  }
  console.log(`  已作废该账号的 ${revoked} 条登录会话\n`)
  closeMetaDb()
  process.exit(0)
}

main()
