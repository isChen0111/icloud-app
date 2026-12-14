/**
 * 用户表读写与密码哈希
 *
 * 安全取舍（为什么是这样，而不是更简单/更复杂）：
 *
 *  - **scrypt 而不是 bcrypt/argon2**：Node 内置 `crypto.scrypt`，零依赖。
 *    这是台家用机器上的照片库，不是公网服务；scrypt 的内存硬化已经远超需要，
 *    再加一个需要编译的原生模块，只会让「换台机器装不上」成为新的故障点。
 *
 *  - **每个用户一份 salt、参数写进哈希串**：`scrypt$N$r$p$salt$hash`。
 *    参数入串是为了将来调参时老密码仍能验——只看 hash 不知道当初用了什么参数，
 *    唯一出路是「全部重设密码」，那对一个家庭相册是不可接受的。
 *
 *  - **比较用 timingSafeEqual**：普通 `===` 会因首个不同字节的位置提前返回，
 *    把「前几位对不对」泄漏给攻击者。
 *
 *  - **每个账号都必须有密码**（2026-12-14 起）：本应用是 web 应用，没有「主机免登录」
 *    这种身份，所有设备一律账号密码登录。列仍可为 NULL，但那是历史遗留，任何写入路径
 *    都不再产生它；`verifyPassword` 对 NULL 一律返回 false（防御，不是功能语义）。
 *
 *  - **术语与列名的对应**（2026-12-14 v7 迁移统一）：
 *      界面「登录账号」= `username`（字母或数字，登录用，不可改）
 *      界面「用户名」  = `nickname`（昵称，只用于显示，可改）
 *      界面「密码」    = `password_hash`
 *    以前 UI 叫「用户名」而列叫 `display_name`，代码里每读一处都要换算一次。
 */
import crypto from 'node:crypto'
import { getMetaDb } from '../../db/libraries.js'

/** 登录账号：字母或数字，2–20 位 */
const MAX_USERNAME = 20
const MIN_USERNAME = 2
/** 昵称：中英文或数字，最多 16 个字 */
const MAX_NICKNAME = 16
/** 密码长度：家用场景不折腾复杂度规则，只挡「1 位」与「超长串拖死 scrypt」 */
export const MIN_PASSWORD_LENGTH = 6
export const MAX_PASSWORD_LENGTH = 64

/** 哈希参数。写进哈希串，将来改这里不会让老密码失效 */
const SCRYPT_N = 16384
const SCRYPT_R = 8
const SCRYPT_P = 1
const SCRYPT_KEYLEN = 64
const SALT_BYTES = 16

export interface UserRow {
  id: number
  /** 登录账号（字母或数字） */
  username: string
  /** 用户名 = 昵称（中文/英文/数字，只用于显示） */
  nickname: string | null
  /** `scrypt$N$r$p$salt$hash`；null 只可能是历史遗留，不再产生 */
  password_hash: string | null
  /** 1 = 这个密码仍是首启写入的初始密码（顶栏据此提示「建议修改」） */
  password_is_default: number
  /** 0 普通用户 / 1 超管。唯一性由 `idx_users_single_super` 部分唯一索引保证 */
  is_super: number
  created_at: string
  last_login_at: string | null
}

/** 可以安全回给前端的最小用户信息（**永远不含 password_hash**） */
export interface PublicUser {
  id: number
  username: string
  nickname: string | null
  isSuper: boolean
  /** 仍在用初始密码：前端显示一条「去改密码」的提示条 */
  usesInitialPassword: boolean
}

export function toPublicUser(user: UserRow): PublicUser {
  return {
    id: user.id,
    username: user.username,
    nickname: user.nickname,
    isSuper: user.is_super === 1,
    usesInitialPassword: user.password_is_default === 1,
  }
}

/**
 * 登录账号校验：字母或数字，2–20 位。
 *
 * **只在创建/修改时用，登录时不校验**：登录只 trim + 非空。否则任何存量账号
 * （早期可能带下划线或中文）会一夜之间被锁在门外，而且回的是「格式不对」，
 * 用户根本不知道该改成什么。
 */
export function validateUsername(name: string): string | null {
  const trimmed = name.trim()
  if (trimmed.length < MIN_USERNAME) return `登录账号至少 ${MIN_USERNAME} 位`
  if (trimmed.length > MAX_USERNAME) return `登录账号不能超过 ${MAX_USERNAME} 位`
  if (!/^[A-Za-z0-9]+$/.test(trimmed)) return '登录账号只能用字母或数字'
  return null
}

/** 昵称校验：中文、英文、数字，1–16 个字（不允许空格与符号，避免「看不见的差异」） */
export function validateNickname(name: string): string | null {
  const trimmed = name.trim()
  if (!trimmed) return '用户名不能为空'
  if (trimmed.length > MAX_NICKNAME) return `用户名不能超过 ${MAX_NICKNAME} 个字`
  if (!/^[\u4e00-\u9fa5A-Za-z0-9]+$/.test(trimmed)) return '用户名只能用中文、字母或数字'
  return null
}

/**
 * 密码校验：6–64 位，不能含空格。
 *
 * 刻意**不限字符种类**：限定「必须大小写+数字+符号」只会把人逼出 `Abc123!` 这种
 * 贴显示器上的密码，而真正该防的是「用初始密码一直不改」。
 */
export function validatePassword(password: string): string | null {
  if (password.length < MIN_PASSWORD_LENGTH) return `密码至少 ${MIN_PASSWORD_LENGTH} 位`
  if (password.length > MAX_PASSWORD_LENGTH) return `密码不能超过 ${MAX_PASSWORD_LENGTH} 位`
  if (/\s/.test(password)) return '密码不能包含空格'
  return null
}

/** 同步实现（scrypt 的 async 版走线程池，登录频率低，但一次 50ms 的同步也够用） */
function hashPasswordSync(password: string): string {
  const salt = crypto.randomBytes(SALT_BYTES)
  const key = crypto.scryptSync(password, salt, SCRYPT_KEYLEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P })
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('base64')}$${key.toString('base64')}`
}

/**
 * 验密码。**async**：scrypt 走线程池，登录那一下不占住事件循环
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
    nickname: (row.nickname as string | null) ?? null,
    password_hash: (row.password_hash as string | null) ?? null,
    password_is_default: (row.password_is_default as number) ?? 0,
    is_super: (row.is_super as number) ?? 0,
    created_at: row.created_at as string,
    last_login_at: (row.last_login_at as string | null) ?? null,
  }
}

/** 登录账号已存在（大小写不敏感冲突） */
export class UserNameTakenError extends Error {
  constructor(readonly username: string) {
    super(`登录账号「${username}」已被占用`)
    this.name = 'UserNameTakenError'
  }
}

/**
 * 已经有一个超管了。
 *
 * 单列一个错误类而不是复用 UserNameTakenError：调用方（建号接口）要给出完全不同的文案，
 * 而且这是**产品约束**（系统只有一个管理员）而不是「起名撞了」，混在一起以后会很难解释。
 */
export class SuperAdminExistsError extends Error {
  constructor() {
    super('系统只能有一个超级管理员')
    this.name = 'SuperAdminExistsError'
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
 * 唯一超管。
 *
 * 表上的 `idx_users_single_super` 保证最多一条。这里仍写 `ORDER BY id ASC LIMIT 1`，
 * 是为了「库被外部工具改坏成两条」时行为确定，而不是让 SQLite 按行序随便挑。
 */
export function findSuper(): UserRow | null {
  const row = getMetaDb().prepare(`SELECT * FROM users WHERE is_super = 1 ORDER BY id ASC LIMIT 1`).get() as
    Record<string, unknown> | undefined
  return row ? toRow(row) : null
}

export function countSupers(): number {
  const row = getMetaDb().prepare(`SELECT COUNT(*) AS n FROM users WHERE is_super = 1`).get() as {
    n: number
  }
  return row.n
}

/**
 * 升为超管。已有超管时会撞唯一索引并抛错——**这是有意的**：
 * 调用方必须先 `countSupers() === 0` 再调，让「什么时候会出两个超管」变成一处能看懂的判断，
 * 而不是靠一条静默的 UPSERT 把它掩盖过去。
 */
export function promoteToSuper(userId: number): void {
  getMetaDb().prepare(`UPDATE users SET is_super = 1 WHERE id = ?`).run(userId)
}

export interface CreateUserInput {
  username: string
  /** 必填：所有账号都必须能独立登录，不存在「无密码账号」 */
  password: string
  nickname?: string
  /** 这个密码是不是首启写入的初始密码（决定顶栏要不要提示「建议修改」） */
  passwordIsDefault?: boolean
  /** 只有首启引导会传 true；管理台建号一律普通用户（唯一超管不可新增） */
  isSuper?: boolean
}

export function createUser(input: CreateUserInput): UserRow {
  const username = input.username.trim()
  const nameError = validateUsername(username)
  if (nameError) throw new Error(nameError)
  if (input.nickname !== undefined) {
    const nickError = validateNickname(input.nickname)
    if (nickError) throw new Error(nickError)
  }
  const pwdError = validatePassword(input.password)
  if (pwdError) throw new Error(pwdError)
  // 唯一性先查一次给出清晰错误；并发下仍可能撞索引，把 SQLITE_CONSTRAINT 也翻译成同一句话
  if (findUserByName(username)) throw new UserNameTakenError(username)
  if (input.isSuper && countSupers() > 0) throw new SuperAdminExistsError()

  const now = new Date().toISOString()
  try {
    const info = getMetaDb()
      .prepare(
        `INSERT INTO users (username, nickname, password_hash, password_is_default, is_super, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        username,
        input.nickname?.trim() || null,
        hashPasswordSync(input.password),
        input.passwordIsDefault ? 1 : 0,
        input.isSuper ? 1 : 0,
        now,
      )
    return getUserById(info.lastInsertRowid as number)!
  } catch (err) {
    const message = String((err as Error).message)
    // 两个唯一索引用同一个 SQLITE_CONSTRAINT 报错，只能靠索引名区分
    if (message.includes('idx_users_single_super')) throw new SuperAdminExistsError()
    if (message.includes('UNIQUE')) throw new UserNameTakenError(username)
    throw err
  }
}

/**
 * 设/改密码。
 *
 * 不再接受 null：原来「清空密码 = 回到仅本机可用」是回环免登录时代的产物，
 * 那个时代结束了，清空密码只会造出一个谁也登不进的账号。
 *
 * `password_is_default` 随手一起写：改过密码就说明不再是初始密码，
 * 顶栏那条「建议修改」的提示条从此不再出现。
 */
export function setPassword(userId: number, password: string, isDefault = false): void {
  const pwdError = validatePassword(password)
  if (pwdError) throw new Error(pwdError)
  getMetaDb()
    .prepare(`UPDATE users SET password_hash = ?, password_is_default = ? WHERE id = ?`)
    .run(hashPasswordSync(password), isDefault ? 1 : 0, userId)
}

/** 登录成功后记一笔（只用于「上次登录时间」展示） */
export function touchLogin(userId: number): void {
  getMetaDb().prepare(`UPDATE users SET last_login_at = ? WHERE id = ?`).run(new Date().toISOString(), userId)
}

/**
 * 改昵称（管理台 / 个人设置用）。
 *
 * **不提供改超管身份的能力**：唯一超管是产品约束，不是可编辑字段。
 * 需要换人时走 `promoteToSuper`（只在「一个超管都没有」的修复路径上调用），
 * 而不是让这个函数接受一个 `isSuper` 参数——那种写法一旦被路由透传，
 * 就变成「超管能给自己再造一个超管」，单超管的约束当场失效。
 */
export function updateUser(userId: number, patch: { nickname?: string | null }): UserRow | null {
  if (patch.nickname !== undefined && patch.nickname !== null) {
    const err = validateNickname(patch.nickname)
    if (err) throw new Error(err)
  }
  if (patch.nickname !== undefined) {
    getMetaDb()
      .prepare(`UPDATE users SET nickname = ? WHERE id = ?`)
      .run(patch.nickname?.trim() || null, userId)
  }
  return getUserById(userId)
}

export function deleteUser(userId: number): void {
  getMetaDb().prepare(`DELETE FROM users WHERE id = ?`).run(userId)
}
