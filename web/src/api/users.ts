/**
 * 管理台域（超管专用）：账号列表、建号、改昵称/密码、看某人的库。
 *
 * 所有接口只对 `isSuper === true` 开放，403 的文案由后端给（「只有超管可以管理账号」），
 * 前端不自己判断「我是不是超管」——前端的判断只用来决定入口显不显示，
 * 不当作权限。
 *
 * 没有「改角色」接口：超管唯一，且由数据库的部分唯一索引保证（`idx_users_single_super`）。
 * 想把别人的号升成超管，只能走 `npm run admin:reset` 那条后路，不做成按钮。
 *
 * 没有「设备列表 / 踢下线」：一个账号同一时刻只有一条会话（后端 `UNIQUE(user_id)`），
 * 设备数只可能是 0 或 1。要让某人下线就改他的密码——那会作废他那唯一一条会话。
 */
import type { AdminLibrary, AdminUser } from '../types'
import { del, get, patch, post } from './http.js'

export function fetchUsers(): Promise<{ users: AdminUser[] }> {
  return get('/users')
}

/** 建号：登录账号 + 密码必填；用户名（昵称）留空则后端用登录账号兜底 */
export function createUser(input: {
  username: string
  nickname?: string
  password: string
}): Promise<{ user: AdminUser }> {
  return post('/users', input)
}

/** 改昵称 / 密码（`nickname: null` = 清空昵称，界面回落到显示登录账号） */
export function updateUser(
  id: number,
  patchBody: { nickname?: string | null; password?: string },
): Promise<{ user: AdminUser }> {
  return patch(`/users/${id}`, patchBody)
}

export function fetchUserLibraries(id: number): Promise<{ libraries: AdminLibrary[] }> {
  return get(`/users/${id}/libraries`)
}

/**
 * 把某账号名下的全部库转给当前超管。
 *
 * 目标写死「当前超管」，不接受 toUserId：这个动作的唯一用途是「要删这个账号了，
 * 先把库捞出来」。转到第三方是二期的转移归属，混进来会让删账号这条路径
 * 多出一个需要校验的目标参数。
 */
export function transferUserLibraries(
  id: number,
): Promise<{ libraries: Array<{ id: number; name: string }> }> {
  return post(`/users/${id}/transfer-libraries`, {})
}

/**
 * 删除账号。
 *
 * `transferLibraries: true` 表示「把库转给我之后再删」——没有它而对方名下有库时，
 * 后端会回 409 `USER_HAS_LIBRARIES`（带库名清单，给弹窗列出来）。
 * 这条确认位是后端强制的：前端哪天把二次确认做漏了，库仍然不会被连坐删掉。
 */
export function deleteUser(
  id: number,
  opts: { transferLibraries?: boolean } = {},
): Promise<{ deleted: string; transferred: Array<{ id: number; name: string }> }> {
  return del(`/users/${id}`, opts)
}
