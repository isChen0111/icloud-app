/**
 * iCloud 认证域：启动认证、喂输入、轮询会话、取消。
 */
import type { AuthSession } from '../types'
import { BASE, fetchWithTimeout, get, post } from './http.js'

/** 启动认证（auth-only；返回会话，前端轮询 fetchAuth） */
export function startAuth(libraryId: number, username: string): Promise<{ ok: boolean; auth: AuthSession }> {
  return post('/auth', { libraryId, username })
}

/** 喂入密码 / 验证码 */
export function sendAuthInput(value: string): Promise<{ ok: boolean; auth: AuthSession }> {
  return post('/auth/input', { value })
}

/** 查询认证会话状态（轮询；传 libraryId 只取属于该库的会话） */
export function fetchAuth(libraryId?: number): Promise<{ auth: AuthSession | null }> {
  return get(libraryId != null ? `/auth?libraryId=${libraryId}` : '/auth')
}

/** 取消认证 */
export function cancelAuth(): Promise<{ ok: boolean }> {
  return fetchWithTimeout(`${BASE}/auth/cancel`, { method: 'POST' }).then((r) => r.json())
}
