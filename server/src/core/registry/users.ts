/**
 * 用户表读写与口令哈希（阶段 3.5-A）
 *
 * 安全取舍（为什么是这样，而不是更简单/更复杂）：
 *
 *  - **scrypt 而不是 bcrypt/argon2**：Node 内置 `crypto.scrypt`，零依赖。
 *    这是台家用机器上的照片库，不是公网服务；scrypt 的内存硬化已经远超需要，
 *    再加一个需要编译的原生模块，只会让「换台机器装不上」成为新的故障点。
 *
 *  - **每个用户一份 salt、参数写进哈希串**：`scrypt$N$r$p$salt$hash`。
 *    参数入串是为了将来调参时老密码仍能验——只看 hash 不知道当初用了什么参数，
 *    唯一出路是「全部重设口令」，那对一个家庭相册是不可接受的。
 *
 *  - **比较用 timingSafeEqual**：普通 `===` 会因首个不同字节的位置提前返回，
 *    把「前几位对不对」泄漏给攻击者。
 *
 *  - **password_hash 允许为 NULL**：本机回环自动登录为 owner（阶段 3.5-A 第 5 项），
 *    所以首启可以不设口令就跑起来；口令是「别的设备要访问」时才需要的东西。
 *    NULL 的语义是「尚未设置口令」——**不是**「空口令可登录」，verify 对它一律返回 false。
 */
import crypto from 'node:crypto'
import { getMetaDb } from '../../db/libraries.js'

/** 登录名与显示名的长度上限（库名是 32，这里同档，避免前端输入框两套规则） */
const MAX_USERNAME = 32
const MAX_DISPLAY_NAME = 32
/** 口令最短长度：家用场景不折腾复杂度规则，只挡「1 位」这种 */
export const MIN_PASSWORD_LENGTH = 6

/** 哈希参数。写进哈希串，将来改这里不会让老口令失效 */
const SCRYPT_N = 16384
const SCRYPT_R = 8
const SCRYPT_P = 1
const SCRYPT_KEYLEN = 64
const SALT_BYTES = 16

export type UserRole = 'owner' | 'member'

export interface UserRow {
  id: number
  username: string
  display_name: string | null
  /** `scrypt$N$r$p$salt$hash`；null = 尚未设置口令 */
  password_hash: string | null
  role: UserRole
  created_at: string
  last_login_at: string | null
}

/** 可以安全回给前端的最小用户信息（**永远不含 password_hash**） */
export interface PublicUser {
  id: number
  username: string
  displayName: string | null
  role: UserRole
  hasPassword: boolean
}

export function toPublicUser(user: UserRow): PublicUser {
  return {
    id: user.id,
    username: user.username,
    displayName: user.display_name,
    role: user.role,
    hasPassword: user.password_hash !== null,
  }
}

/** 用户名校验：非空、≤32、不含控制字符。允许中文与空格（家用，不做英文标识符强制） */
export function validateUsername(name: string): string | null {
  const trimmed = name.trim()
  if (!trimmed) return '用户名不能为空'
  if (trimmed.length > MAX_USERNAME) return `用户名不能超过 ${MAX_USERNAME} 个字符`
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return '用户名不能包含控制字符'
  return null
}

export function validateDisplayName(name: string): string | null {
  const trimmed = name.trim()
  if (trimmed.length > MAX_DISPLAY_NAME) return `显示名不能超过 ${MAX_DISPLAY_NAME} 个字符`
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return '显示名不能包含控制字符'
  return null
}

export function validatePassword(password: string): string | null {
  if (password.length < MIN_PASSWORD_LENGTH) return `口令至少 ${MIN_PASSWORD_LENGTH} 位`
  // 上限防「拿 10MB 字符串来算 scrypt」把 CPU 拖死；72 是 bcrypt 的历史习惯，这里放宽到 128
  if (password.length > 128) return '口令不能超过 128 位'
  return null
}

/** 同步实现（scrypt 的 async 版走线程池，登录频率低，但一次 50ms 的同步也够用） */
function hashPasswordSync(password: string): string {
  const salt = crypto.randomBytes(SALT_BYTES)
  const key = crypto.scryptSync(password, salt, SCRYPT_KEYLEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P })
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('base64')}$${key.toString('base64')}`
}

/**
 * 验口令。**async**：scrypt 走线程池，登录那一下不占住事件循环
 * （同步版 50ms 会卡住同一刻的缩略图请求与扫描进度上报）。
 *
 * 任何解析失败（格式不对、参数非法）都当验证失败，不抛错——
 * 抛错会把「这个账号的哈希坏了」的信息漏给调用方。
 */
export async function verifyPassword(user: UserRow, password: string): Promise<boolean> {
  if (!user.password_hash) return false
  const parts = user.password_hash.split('$')
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false
  const [, nRaw, rRaw, pRaw, saltB64, keyB64] = parts
  const N = Number(nRaw)
  const r = Number(rRaw)
  const p = Number(pRaw)
  if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p)) return false
  const salt = Buffer.from(saltB64!, 'base64')
  const expected = Buffer.from(keyB64!, 'base64')
  if (salt.length === 0 || expected.length === 0) return false
  try {
    const actual = await new Promise<Buffer>((resolve, reject) => {
      crypto.scrypt(password, salt, expected.length, { N, r, p }, (err, key) => {
        if (err) reject(err)
        else resolve(key)
      })
    })
    // 长度不同时 timingSafeEqual 会抛错，先判长度（长度本身不是秘密）
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected)
  } catch {
    return false
  }
}

function toRow(row: Record<string, unknown>): UserRow {
  return {
    id: row.id as number,
    username: row.username as string,
    display_name: (row.display_name as string | null) ?? null,
    password_hash: (row.password_hash as string | null) ?? null,
    role: (row.role as UserRole) ?? 'member',
    created_at: row.created_at as string,
    last_login_at: (row.last_login_at as string | null) ?? null,
  }
}

/** 用户已存在（用户名大小写不敏感冲突） */
export class UserNameTakenError extends Error {
  constructor(readonly username: string) {
    super(`用户名「${username}」已被占用`)
    this.name = 'UserNameTakenError'
  }
}

/** 按登录名查（大小写不敏感，与 users 表的 lower(username) 唯一索引同口径） */
export function findUserByName(username: string): UserRow | null {
  const row = getMetaDb()
    .prepare(`SELECT * FROM users WHERE lower(username) = lower(?) LIMIT 1`)
    .get(username.trim()) as Record<string, unknown> | undefined
  return row ? toRow(row) : null
}

export function getUserById(id: number): UserRow | null {
  const row = getMetaDb().prepare(`SELECT * FROM users WHERE id = ?`).get(id) as
    Record<string, unknown> | undefined
  return row ? toRow(row) : null
}

export function listUsers(): UserRow[] {
  const rows = getMetaDb().prepare(`SELECT * FROM users ORDER BY id ASC`).all() as Record<string, unknown>[]
  return rows.map(toRow)
}

export function countUsers(): number {
  const row = getMetaDb().prepare(`SELECT COUNT(*) AS n FROM users`).get() as { n: number }
  return row.n
}

/**
 * 有多少账号设了口令。
 *
 * 登录页要用它回答一个必须回答的问题：「这台设备为什么登录不了」。
 * 全库 0 个口令账号时，远程设备无论输什么都进不来，这不是口令错——
 * 提示「用户名或口令不正确」会让人反复重试，必须单独说「去电脑上设一个口令」。
 */
export function countPasswordUsers(): number {
  const row = getMetaDb()
    .prepare(`SELECT COUNT(*) AS n FROM users WHERE password_hash IS NOT NULL`)
    .get() as {
    n: number
  }
  return row.n
}

/** 超管（首个 owner）。多 owner 也只会返回最早那个，够用 */
export function findOwner(): UserRow | null {
  const row = getMetaDb()
    .prepare(`SELECT * FROM users WHERE role = 'owner' ORDER BY id ASC LIMIT 1`)
    .get() as Record<string, unknown> | undefined
  return row ? toRow(row) : null
}

export interface CreateUserInput {
  username: string
  /** 不传 = 不设口令（仅本机回环可用，直到设置口令） */
  password?: string
  displayName?: string
  role?: UserRole
}

export function createUser(input: CreateUserInput): UserRow {
  const username = input.username.trim()
  const nameError = validateUsername(username)
  if (nameError) throw new Error(nameError)
  if (input.displayName !== undefined) {
    const displayError = validateDisplayName(input.displayName)
    if (displayError) throw new Error(displayError)
  }
  if (input.password !== undefined) {
    const pwdError = validatePassword(input.password)
    if (pwdError) throw new Error(pwdError)
  }
  // 唯一性先查一次给出清晰错误；并发下仍可能撞索引，把 SQLITE_CONSTRAINT 也翻译成同一句话
  if (findUserByName(username)) throw new UserNameTakenError(username)

  const now = new Date().toISOString()
  try {
    const info = getMetaDb()
      .prepare(
        `INSERT INTO users (username, display_name, password_hash, role, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        username,
        input.displayName?.trim() || null,
        input.password === undefined ? null : hashPasswordSync(input.password),
        input.role ?? 'member',
        now,
      )
    return getUserById(info.lastInsertRowid as number)!
  } catch (err) {
    if (String((err as Error).message).includes('UNIQUE')) throw new UserNameTakenError(username)
    throw err
  }
}

/** 设/改口令（为 null 表示清空，回到「仅本机可用」） */
export function setPassword(userId: number, password: string | null): void {
  if (password !== null) {
    const pwdError = validatePassword(password)
    if (pwdError) throw new Error(pwdError)
  }
  getMetaDb()
    .prepare(`UPDATE users SET password_hash = ? WHERE id = ?`)
    .run(password === null ? null : hashPasswordSync(password), userId)
}

/** 登录成功后记一笔（只用于「上次登录时间」展示） */
export function touchLogin(userId: number): void {
  getMetaDb().prepare(`UPDATE users SET last_login_at = ? WHERE id = ?`).run(new Date().toISOString(), userId)
}

/**
 * 改显示名 / 角色（管理台用）。
 *
 * 不在这里判「最后一个超管不能降级」——那是管理台的口径，不是数据层的约束：
 * 数据层允许「没有 owner」（启动时 bootstrapOwner 会自己修回来），
 * 让本函数静默拒绝只会让调用方以为改成功了。
 */
export function updateUser(
  userId: number,
  patch: { displayName?: string | null; role?: UserRole },
): UserRow | null {
  if (patch.displayName !== undefined && patch.displayName !== null) {
    const err = validateDisplayName(patch.displayName)
    if (err) throw new Error(err)
  }
  if (patch.role !== undefined) {
    getMetaDb().prepare(`UPDATE users SET role = ? WHERE id = ?`).run(patch.role, userId)
  }
  if (patch.displayName !== undefined) {
    getMetaDb()
      .prepare(`UPDATE users SET display_name = ? WHERE id = ?`)
      .run(patch.displayName?.trim() || null, userId)
  }
  return getUserById(userId)
}

export function deleteUser(userId: number): void {
  getMetaDb().prepare(`DELETE FROM users WHERE id = ?`).run(userId)
}
