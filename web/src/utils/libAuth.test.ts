/**
 * `utils/libAuth.ts` 的用例（阶段 5-1）
 *
 * 这个模块只有 93 行纯函数，但它决定 12 处界面：库卡片标签、入口按钮文案、
 * 同步按钮是否放行、顶栏「继续登录 / 重新登录」出口。判错一档的后果是具体的：
 * 纯本地库被永远提示「还差一步登录」，或者会话过期了却还让用户点同步。
 *
 * 所以这里全部按**处境**写用例，不按函数写：先问「这台库现在是什么处境」，
 * 再断言四态与三处文案是否一致。
 */
import { describe, expect, test } from 'vitest'
import {
  canSync,
  libAuthAction,
  libAuthHint,
  libAuthLabel,
  libAuthState,
  libAuthTone,
  type LibAuthState,
} from './libAuth'

const STATES: LibAuthState[] = ['local', 'pending', 'expired', 'authed']

describe('libAuthState：两个字段拼出四态', () => {
  test('拿不到库信息 → local（不能因为「不知道」就催人去登录）', () => {
    expect(libAuthState(null)).toBe('local')
    expect(libAuthState(undefined)).toBe('local')
  })

  test('没有 account → 纯本地，哪怕 auth_status 写着 authed', () => {
    // 账号字段没了就不能声称「已链接」：这是库被重建 / 配置被清过之后的真实形态，
    // 此时显示「已链接 + 可同步」会把人带到一个必然 409 的按钮上
    expect(libAuthState({ account: null, authStatus: 'authed' })).toBe('local')
    expect(libAuthState({ account: '', authStatus: 'authed' })).toBe('local')
    expect(libAuthState({ account: '   ', authStatus: 'authed' })).toBe('local')
  })

  test('account 有值 + authed → 已链接', () => {
    expect(libAuthState({ account: 'me@icloud.com', authStatus: 'authed' })).toBe('authed')
  })

  test('account 有值 + expired → 过期', () => {
    expect(libAuthState({ account: 'me@icloud.com', authStatus: 'expired' })).toBe('expired')
  })

  test('account 有值 + none/缺失/未知值 → 待完成（点过登录但从未成功）', () => {
    for (const authStatus of ['none', undefined, null, '', 'whatever']) {
      expect(libAuthState({ account: 'me@icloud.com', authStatus })).toBe('pending')
    }
  })

  test('account 前后空格不影响判断', () => {
    expect(libAuthState({ account: '  me@icloud.com  ', authStatus: 'authed' })).toBe('authed')
  })
})

describe('四态的文案与色调', () => {
  test('标签：四态各不相同', () => {
    const labels = STATES.map(libAuthLabel)
    expect(labels).toEqual(['纯本地', '待完成登录', '会话过期', '已链接'])
    expect(new Set(labels).size).toBe(4)
  })

  test('入口按钮：只有已链接不需要入口，其余三态都要给', () => {
    expect(libAuthAction('authed')).toBeNull()
    expect(libAuthAction('local')).toBe('绑定 iCloud')
    expect(libAuthAction('pending')).toBe('继续登录')
    expect(libAuthAction('expired')).toBe('重新登录')
  })

  test('解释文案：四态都有，且互不相同', () => {
    const hints = STATES.map(libAuthHint)
    expect(hints.every((h) => h.length > 0)).toBe(true)
    expect(new Set(hints).size).toBe(4)
  })

  test('色调：纯本地是中性（不是问题），过期/未完是警告', () => {
    expect(libAuthTone('authed')).toBe('ok')
    expect(libAuthTone('local')).toBe('idle')
    expect(libAuthTone('pending')).toBe('warn')
    expect(libAuthTone('expired')).toBe('warn')
  })

  test('一致性：任何一态都能同时拿到标签、文案与色调（不会出现 undefined）', () => {
    for (const s of STATES) {
      expect(typeof libAuthLabel(s)).toBe('string')
      expect(typeof libAuthHint(s)).toBe('string')
      expect(['ok', 'warn', 'idle']).toContain(libAuthTone(s))
    }
  })
})

describe('canSync：只有已链接放行', () => {
  test('四态里只有 authed 为 true', () => {
    expect(STATES.map(canSync)).toEqual([false, false, false, true])
  })

  test('「有入口」不等于「能同步」：待完成与过期都给了按钮，但都不放行', () => {
    for (const s of ['pending', 'expired', 'local'] as LibAuthState[]) {
      expect(libAuthAction(s)).not.toBeNull()
      expect(canSync(s)).toBe(false)
    }
  })
})
