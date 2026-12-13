/**
 * 应用账号域：登录 / 登出 / 我是谁 / 设备列表。
 *
 * 与 `auth.ts`（iCloud 账号）分开：后者是 icloudpd 的 Apple ID 认证，
 * 两件事共用一个名字，改错文件只是时间问题。
 */
import type { DevicesResult, SessionInfo, SessionUser } from '../types'
import { get, post } from './http.js'

/**
 * 我是谁。
 *
 * 未登录时后端回 `user: null`（200），**不是 401**——前端要靠这个响应决定
 * 渲染登录页还是主界面；把「没登录」当错误处理，启动流程只会显示一条红色报错。
 */
export function fetchSession(): Promise<SessionInfo> {
  return get<SessionInfo>('/session')
}

/** 登录：失败时抛后端的中文文案（「用户名或口令不正确」/「还没设置口令」） */
export function login(username: string, password: string): Promise<{ user: SessionUser }> {
  return post('/session/login', { username, password })
}

/** 登出：永远成功（本来就没登录也算成功） */
export function logout(): Promise<{ ok: boolean }> {
  return post('/session/logout', {})
}

/** 当前账号的登录设备（`current` 标出这台） */
export function fetchDevices(): Promise<DevicesResult> {
  return get<DevicesResult>('/session/devices')
}

/** 踢掉一台设备（`key` 是会话摘要，来自设备列表） */
export function revokeDevice(key: string): Promise<DevicesResult> {
  return post('/session/devices/revoke', { key })
}
