/**
 * 应用账号域：登录 / 登出 / 我是谁 / 首启设置口令。
 *
 * 与 `auth.ts`（iCloud 账号）分开：后者是 icloudpd 的 Apple ID 认证，
 * 两件事共用一个名字，改错文件只是时间问题。
 *
 * 没有「设备列表 / 踢下线」：一个账号同一时刻只有一条会话（后端 `UNIQUE(user_id)`），
 * 所以「踢下线」= 自己在别处登录，由 `login(force)` 表达。
 */
import type { SessionInfo, SessionUser } from '../types'
import { ApiError, get, post } from './http.js'

/**
 * 我是谁。
 *
 * 未登录时后端回 `user: null`（200），**不是 401**——前端要靠这个响应决定
 * 渲染登录页还是主界面；把「没登录」当错误处理，启动流程只会显示一条红色报错。
 */
export function fetchSession(): Promise<SessionInfo> {
  return get<SessionInfo>('/session')
}

/**
 * 登录：失败时抛后端的中文文案（「用户名或口令不正确」/「还没设置口令」）。
 *
 * `force` 的语义是「我知道这个号在别处用着，仍然继续」：
 * 不传时若已有活跃会话，后端回 409 `SESSION_ACTIVE`，`details.device` 说明是哪台。
 * 做成两步而不是默认挤掉——这个应用的主场景是「客厅大屏常驻 + 手机随手看一眼」，
 * 静默踢会让大屏莫名回到登录页，而用户没意识到是自己刚才在手机上登了录。
 */
export function login(username: string, password: string, force = false): Promise<{ user: SessionUser }> {
  return post('/session/login', force ? { username, password, force: true } : { username, password })
}

/** 登出：永远成功（本来就没登录也算成功） */
export function logout(): Promise<{ ok: boolean }> {
  return post('/session/logout', {})
}

/**
 * 首次设置超管口令（引导期唯一出口，后端**只接受本机回环**）。
 *
 * 设完立刻签发会话，不用让用户马上再输一遍。
 */
export function setup(password: string): Promise<{ user: SessionUser }> {
  return post('/session/setup', { password })
}

/** 409 接管确认的 details 形状（后端 `describeDevice` 折出来的设备名） */
export interface SessionActiveDetails {
  device: string
  lastSeenAt: string
}

/** 是不是「这个号正在别处使用」——登录页据此换成接管确认，而不是红条 */
export function isSessionActive(err: unknown): err is ApiError {
  return err instanceof ApiError && err.code === 'SESSION_ACTIVE'
}

/** 从冲突错误里取设备描述；取不到就给一句兜底文案 */
export function deviceOfConflict(err: ApiError): string {
  const details = err.details as Partial<SessionActiveDetails> | undefined
  return typeof details?.device === 'string' ? details.device : '另一台设备'
}
