/**
 * 首启引导：保证有且仅有一个超管，空白安装等待用户完成首次设置。
 *
 * 有用户但没有超管时把最早那个升上来。全新安装不创建任何可登录账号，
 * 由首次设置接口在管理员选择密码后原子创建唯一超管。
 *
 * 不认领无主库：`owner_user_id` 是 NOT NULL（v5），那条路已经被堵死了。
 * 不自动建库：建库是用户的决定（库名、要不要连 iCloud），属于前端引导流程。
 */
import { createLogger } from '../logger.js'
import { getMetaDb } from '../../db/libraries.js'
import {
  countUsers,
  createUser,
  findSuper,
  listUsers,
  promoteToSuper,
  type CreateUserInput,
  type UserRow,
} from './users.js'

const log = createLogger('users')

export interface BootstrapResult {
  /** 唯一超管；null 表示首次设置尚未完成 */
  superUser: UserRow | null
  /** 本次启动是否需要通过首次设置创建管理员 */
  setupRequired: boolean
}

export class InitialSetupCompleteError extends Error {
  constructor() {
    super('管理员已设置，首次设置入口已关闭')
    this.name = 'InitialSetupCompleteError'
  }
}

/** 首次设置期间唯一开放的账号创建操作；事务内检查保证并发请求只有一个能成功。 */
export function createInitialSuper(
  input: Pick<CreateUserInput, 'username' | 'password' | 'nickname'>,
): UserRow {
  const db = getMetaDb()
  const create = db.transaction(() => {
    if (countUsers() !== 0) throw new InitialSetupCompleteError()
    return createUser({ ...input, isSuper: true })
  })
  return create.immediate()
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
  let superUser = findSuper()

  if (!superUser && countUsers() > 0) {
    const first = listUsers()[0]!
    promoteToSuper(first.id)
    superUser = findSuper()!
    log.warn(`[users] 用户表里没有超管，已把最早的账号「${superUser.username}」提升为超管`)
  }

  return { superUser, setupRequired: superUser === null }
}
