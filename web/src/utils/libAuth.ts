/**
 * 库的 iCloud 链接状态 —— 四态，前端唯一判断入口。
 *
 * 为什么必须四态：`authStatus !== 'authed'` 只有「能用 / 不能用」两个答案，
 * 但「不能用」背后是三种完全不同的处境，用户该做的事也不同：
 *
 *   local   从没绑过账号   → 不该提示登录，也不该显示同步入口（这个库就是纯本地的）
 *   pending 点过登录没成功 → 「继续登录」
 *   expired 会话过期       → 「重新登录」
 *   authed  正常           → 显示同步
 *
 * 混成一句「未链接 iCloud + 登录按钮」的后果很具体：用户建一个纯本地库（只导入自己的照片），
 * 界面会永远告诉他「还差一步登录」，而他根本不需要 iCloud。
 *
 * 判断只依赖两个字段（`account` + `auth_status`），不引入新字段：
 * `icloudpd/sync.ts` 早已写明「`account` 有值 + `auth_status='none'` = 点过登录但从未成功」。
 */
export type LibAuthState = 'local' | 'pending' | 'expired' | 'authed'

export interface LibAuthInput {
  account?: string | null
  authStatus?: string | null
}

/**
 * @param lib 库信息；`null`/`undefined`（如 stats 还没回来）按纯本地处理，
 *            调用方通常已经先判了空，这里只是给个不会误报「去登录」的兜底。
 */
export function libAuthState(lib: LibAuthInput | null | undefined): LibAuthState {
  if (!lib) return 'local'
  if (!(lib.account ?? '').trim()) return 'local'
  if (lib.authStatus === 'authed') return 'authed'
  if (lib.authStatus === 'expired') return 'expired'
  return 'pending'
}

/** 卡片上的短标签 */
export function libAuthLabel(state: LibAuthState): string {
  switch (state) {
    case 'authed':
      return '已链接'
    case 'expired':
      return '会话过期'
    case 'pending':
      return '待完成登录'
    case 'local':
      return '纯本地'
  }
}

/**
 * 入口按钮的文案；`null` = 不需要入口（已链接）。
 * 纯本地库也要给一个入口——「现在不用 iCloud」和「以后想用」是两件事，
 * 缺了它，用户只能删库重建（U-2 的补绑口径）。
 */
export function libAuthAction(state: LibAuthState): string | null {
  switch (state) {
    case 'authed':
      return null
    case 'expired':
      return '重新登录'
    case 'pending':
      return '继续登录'
    case 'local':
      return '绑定 iCloud'
  }
}

/** 一行解释：按钮 title、同步锁提示共用 */
export function libAuthHint(state: LibAuthState): string {
  switch (state) {
    case 'authed':
      return 'iCloud 已链接，可以同步'
    case 'expired':
      return 'iCloud 会话已过期，重新登录后再点击「继续拉取」'
    case 'pending':
      return '上次登录没有完成，继续登录后才能从 iCloud 同步'
    case 'local':
      return '这个库没有绑定 iCloud，只用于导入和浏览本机照片'
  }
}

/** 同步是否放行：只有 authed。其余三态后端也会 409，前端先挡住省得白点 */
export function canSync(state: LibAuthState): boolean {
  return state === 'authed'
}

/** 状态标签的色调：已链接=正常，过期/未完=警告，纯本地=中性（不是问题状态） */
export function libAuthTone(state: LibAuthState): 'ok' | 'warn' | 'idle' {
  if (state === 'authed') return 'ok'
  if (state === 'local') return 'idle'
  return 'warn'
}
