/**
 * 首启引导：保证有且仅有一个超管。
 *
 * 只做一件事：users 表为空时按 `config.initialAdmin` 建出超管（**带密码**），
 * 或者「有用户但没有超管」时把最早那个升上来。
 *
 * 为什么首启就写死密码而不是让人在引导页设：本应用是 web 应用，没有「主机」这个
 * 特殊身份，所有设备一律账号密码登录。首启若没有任何能登录的账号，就没有人能进；
 * 上一版为此造了「本机回环免登录 + 远程 403 引导期」的双轨机制，等于自己给自己
 * 出了一个只有自己才需要解决的问题。配置里给一个能登录的账号是最短的路径，
 * 代价是默认密码是公开的——用 `password_is_default` 标记 + 顶栏提示条来对冲。
 *
 * 不认领无主库：`owner_user_id` 是 NOT NULL（v5），那条路已经被堵死了。
 * 不自动建库：建库是用户的决定（库名、要不要连 iCloud），属于前端引导流程。
 */
import { config } from '../../config.js'
import { createLogger } from '../logger.js'
import { countUsers, createUser, findSuper, listUsers, promoteToSuper, type UserRow } from './users.js'

const log = createLogger('users')

export interface BootstrapResult {
  /** 唯一超管 */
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
  const { username, password, nickname } = config.initialAdmin
  let created = false
  let superUser = findSuper()

  if (countUsers() === 0) {
    superUser = createUser({
      username,
      password,
      nickname,
      passwordIsDefault: true,
      isSuper: true,
    })
    created = true
    log.info(`[users] 首次启动：已创建管理员账号「${superUser.username}」，初始密码取自配置`)
    log.warn('[users] 初始密码是公开的默认值，局域网内谁都能猜开。登录后请立即修改（右上角头像 › 修改密码）')
  } else if (!superUser) {
    const first = listUsers()[0]!
    promoteToSuper(first.id)
    superUser = findSuper()!
    log.warn(`[users] 用户表里没有超管，已把最早的账号「${superUser.username}」提升为超管`)
  }

  return { superUser, created }
}
