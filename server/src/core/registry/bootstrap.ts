/**
 * 首启引导：保证有且仅有一个超管。
 *
 * 只做一件事：users 表为空时建出超管（不设口令），或者「有用户但没有超管」时
 * 把最早那个升上来。**不再认领无主库**——`owner_user_id` 现在是 NOT NULL，
 * 「先建一个无主库、下次启动再认领」那条路已经在 meta.db v5 迁移里被堵死了。
 *
 * 为什么首启不设口令：口令由引导页（`POST /api/setup`）当场取，比随机生成一个
 * 「用户既不知道也改不了」的串更好。`password_hash` 为 NULL 的语义是「尚未设置」，
 * 不是「空口令可登录」——`verifyPassword` 对它一律返回 false。
 *
 * 为什么不做成「无库时自动建库」：建库是用户的决定（库名、要不要连 iCloud），
 * 属于前端引导流程，后端不替他命名。
 */
import { createLogger } from '../logger.js'
import {
  countUsers,
  createUser,
  findSuper,
  listUsers,
  promoteToSuper,
  toPublicUser,
  type PublicUser,
  type UserRow,
} from './users.js'

const log = createLogger('users')

/** 首启自动建的账号名。用户可以在引导页改掉，这里只是个能登录的标识 */
export const DEFAULT_SUPER_USERNAME = 'admin'

export interface BootstrapResult {
  /** 唯一超管。启动日志与登录页的「设置口令」提示都用它 */
  superUser: UserRow
  /** 本次是否新建了超管（首启为 true，之后每次启动都是 false） */
  created: boolean
}

/**
 * 幂等：每次启动都调用。
 *
 * 「users 有数据但没有超管」这种状态是外部改库或半途失败留下的，这里顺手修：
 * 把最早的那个用户升为超管，并记 warn。不修的话权限判断会认为「没有任何超管」，
 * 管理台所有入口都打不开，而且没有任何提示能说明原因。
 *
 * `findSuper()` 返回 null 就等价于「0 条超管」，所以这里不需要再判一次
 * `countSupers()`——判了反而要解释「为什么两个判断可能不一致」。
 */
export function bootstrapSuper(): BootstrapResult {
  let created = false
  let superUser = findSuper()

  if (countUsers() === 0) {
    superUser = createUser({ username: DEFAULT_SUPER_USERNAME, displayName: '本机主人', isSuper: true })
    created = true
    log.info(`[users] 首次启动：已创建超管账号「${superUser.username}」（尚未设置口令，需在引导页设置）`)
  } else if (!superUser) {
    const first = listUsers()[0]!
    promoteToSuper(first.id)
    superUser = findSuper()!
    log.warn(`[users] 用户表里没有超管，已把最早的账号「${superUser.username}」提升为超管`)
  }

  return { superUser, created }
}

/** 超管的公开信息（登录页/引导页用它决定要不要显示「设置口令」） */
export function currentSuperPublic(): PublicUser | null {
  const superUser = findSuper()
  return superUser ? toPublicUser(superUser) : null
}

/**
 * 是否还在「引导期」：超管存在，但还没设口令。
 *
 * 这一个判断同时决定三件事，所以必须只有一处定义：
 *   ① 本机回环要不要自动签发会话（引导期要，否则没人能调 `POST /api/session/setup`；
 *      设完口令之后就不再自动签发，本机改走正常的 30 天 cookie）；
 *   ② 别的设备是不是一律回 `SETUP_REQUIRED`（引导期谁都进不来，直接说清原因，
 *      比让它们在登录页反复试一个不存在的口令好）；
 *   ③ 前端要不要渲染「首次设置」页。
 *
 * 判定用「超管没口令」而不是「口令账号数为 0」：后者在有多个普通账号时也可能为 0，
 * 但它回答的是另一个问题。
 */
export function isSetupRequired(): boolean {
  const superUser = findSuper()
  return superUser !== null && superUser.password_hash === null
}
