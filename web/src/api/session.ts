/**
 * 应用账号域：登录 / 登出 / 我是谁 / 改密码。
 *
 * 与 `auth.ts`（iCloud 账号）分开：后者是 icloudpd 的 Apple ID 认证，
 * 两件事共用一个名字，改错文件只是时间问题。
 *
 * 没有「设备列表 / 踢下线」：一个账号同一时刻只有一条会话（后端 `UNIQUE(user_id)`），
 * 所以「踢下线」= 自己在别处登录，由 `login(force)` 表达。
 * 全新安装必须先通过首次设置创建管理员并设置密码。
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

/** 全新安装时创建唯一管理员；后端在事务中确保该入口只成功一次 */
export function setupInitialAdmin(
  username: string,
  nickname: string,
  password: string,
): Promise<{ user: SessionUser }> {
  return post('/session/setup', { username, nickname, password })
}

/**
 * 登录：失败时抛后端的中文文案（「登录账号或密码不正确」）。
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
 * 改自己的密码（所有人都能用，不需要超管）。
 *
 * 后端要求验旧密码：会话 cookie 不代表「坐在机器前的是本人」（没锁屏的电脑、借出去的手机）。
 * 改完其它设备的会话作废、当前这台保留——用户不必改完再去输一遍。
 */
export function changePassword(currentPassword: string, newPassword: string): Promise<{ user: SessionUser }> {
  return post('/session/password', { currentPassword, newPassword })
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
