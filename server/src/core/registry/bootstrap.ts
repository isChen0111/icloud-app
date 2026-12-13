/**
 * 首启引导：建 owner + 认领无主库（阶段 3.5-A 第 4 项）
 *
 * 顺序不能反：先有用户，才谈得上「库归谁」。所以这里做两件事，且必须**在
 * 任何权限判断生效之前**跑完：
 *   ① users 表为空 → 建出一个 owner（不设口令，本机回环自动登录，见 http/session.ts）
 *   ② 把 owner_user_id 为 NULL 的库认领给 owner（升级上来的老库全靠这一步才进得去）
 *
 * 为什么不设口令：本机回环自动签发 owner session，口令是「别的设备要访问」时才需要的。
 * 首启硬塞一个随机口令，用户既不知道也改不了（管理台在阶段 3.5-C），等于把远程访问
 * 锁死又给不出钥匙。password_hash 为 NULL 的语义是「尚未设置」，不是「空口令可登录」。
 *
 * 为什么不做成「无库时自动建库」：建库是用户的决定（库名、要不要连 iCloud），
 * 属于前端引导流程，后端不替他命名。
 */
import { getMetaDb } from '../../db/libraries.js'
import { createLogger } from '../logger.js'
import { adoptOrphanLibraries } from './members.js'
import {
  countUsers,
  createUser,
  findOwner,
  listUsers,
  toPublicUser,
  type PublicUser,
  type UserRow,
} from './users.js'

const log = createLogger('users')

/** 首启自动建的账号名。用户可以后来改名（阶段 3.5-C），这里只是个能登录的标识 */
export const DEFAULT_OWNER_USERNAME = 'owner'

export interface BootstrapResult {
  owner: UserRow
  /** 本次是否新建了 owner（首启为 true，之后每次启动都是 false） */
  createdOwner: boolean
  /** 本次认领的无主库数量 */
  adopted: number
}

/**
 * 幂等：每次启动都调用。
 *
 * 「users 有数据但没有 owner」这种状态是外部改库或半途失败留下的，这里顺手修：
 * 把最早的那个用户升为 owner，并记 warn。不修的话权限判断会认为「没有任何超管」，
 * 管理台所有入口都打不开，而且没有任何提示能说明原因。
 */
export function bootstrapOwner(): BootstrapResult {
  let createdOwner = false
  let owner = findOwner()

  if (countUsers() === 0) {
    owner = createUser({ username: DEFAULT_OWNER_USERNAME, displayName: '本机主人', role: 'owner' })
    createdOwner = true
    log.info(`[users] 首次启动：已创建本机主人账号「${owner.username}」（尚未设置口令，仅本机可用）`)
  } else if (!owner) {
    const first = listUsers()[0]!
    getMetaDb().prepare(`UPDATE users SET role = 'owner' WHERE id = ?`).run(first.id)
    owner = findOwner()!
    log.warn(`[users] 用户表里没有 owner，已把最早的账号「${owner.username}」提升为 owner`)
  }

  const adopted = adoptOrphanLibraries(owner.id)
  if (adopted > 0) log.info(`[users] 已把 ${adopted} 个无主照片库认领给「${owner.username}」`)

  return { owner, createdOwner, adopted }
}

/** 当前 owner 的公开信息（登录页/管理台用它决定要不要显示「设置口令」） */
export function currentOwnerPublic(): PublicUser | null {
  const owner = findOwner()
  return owner ? toPublicUser(owner) : null
}
