/**
 * 管理台域（超管专用）：账号列表、建号、改角色/口令、看某人的库与设备。
 *
 * 所有接口只对 `role === 'owner'` 开放，403 的文案由后端给（「只有超管可以管理账号」），
 * 前端不自己判断「我是不是超管」——前端的判断只用来决定入口显不显示，
 * 不当作权限。
 */
import type { AdminLibrary, AdminUser, DevicesResult } from '../types'
import { get, patch, post } from './http.js'

export function fetchUsers(): Promise<{ users: AdminUser[] }> {
  return get('/users')
}

export function createUser(input: {
  username: string
  displayName?: string
  password?: string
  role?: 'owner' | 'member'
}): Promise<{ user: AdminUser }> {
  return post('/users', input)
}

/** 改显示名 / 角色 / 口令；`password: null` = 清空口令（回到「仅本机可用」） */
export function updateUser(
  id: number,
  patchBody: { displayName?: string | null; password?: string | null; role?: 'owner' | 'member' },
): Promise<{ user: AdminUser }> {
  return patch(`/users/${id}`, patchBody)
}

export function fetchUserLibraries(id: number): Promise<{ libraries: AdminLibrary[] }> {
  return get(`/users/${id}/libraries`)
}

export function fetchUserDevices(id: number): Promise<DevicesResult> {
  return get(`/users/${id}/devices`)
}

export function revokeUserDevice(id: number, key: string): Promise<DevicesResult> {
  return post(`/users/${id}/devices/revoke`, { key })
}
