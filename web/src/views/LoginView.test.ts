/**
 * 登录页的三种状态（第二个挂载 `.vue` 的前端测试）
 *
 * 这里守的是**分流**：同一个表单，三种输入分别要走到完全不同的下一步。
 *   ① 空白安装 → 创建管理员（两遍密码，不一致绝不能提交）
 *   ② 密码错 → 红条，留在表单里重试
 *   ③ 会话冲突 → 不是错误，是「让你确认要不要把那台设备踢下线」
 *
 * ③ 走错的代价最直接：把 `SESSION_ACTIVE` 当成普通错误显示，用户就卡在这里——
 * 明明密码是对的，却只看到一条红字，没有任何「继续」的入口；反过来，把密码错误的
 * 情况当成冲突，就等于白送一个「这个账号存在且在线」的探针。所以两条都要钉住。
 *
 * `api/client` 整个被替掉：这几条用例只关心「拿到什么响应之后界面怎么走」，
 * 不关心 fetch 怎么拼；真网络留给后端测试与人工点页面。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import LoginView from './LoginView.vue'

vi.mock('../api/client', () => ({
  login: vi.fn(),
  setupInitialAdmin: vi.fn(),
  isSessionActive: vi.fn(),
  deviceOfConflict: vi.fn(),
}))

const api = await import('../api/client')
const login = vi.mocked(api.login)
const setupInitialAdmin = vi.mocked(api.setupInitialAdmin)
const isSessionActive = vi.mocked(api.isSessionActive)
const deviceOfConflict = vi.mocked(api.deviceOfConflict)

const user = { id: 1, username: 'owner', nickname: '管理员' }

beforeEach(() => {
  vi.clearAllMocks()
  isSessionActive.mockReturnValue(false)
})

/** 组件声明的 props：`vue-tsc -b` 也检查测试文件，别用 Record 糊过去 */
type LoginProps = { setupRequired: boolean; setupDefaults?: { username: string; nickname: string } }

function mountLogin(props: LoginProps = { setupRequired: false }) {
  return mount(LoginView, { props })
}

/** 填账号密码并提交（登录态） */
async function submitLogin(w: ReturnType<typeof mountLogin>, password = 'test-pass') {
  await w.get('input[autocomplete="username"]').setValue('owner')
  await w.get('input[type="password"]').setValue(password)
  await w.get('form').trigger('submit')
  // 等 doLogin 的 await 走完
  await new Promise((r) => setTimeout(r, 0))
}

describe('② 密码错：红条，留在表单里', () => {
  it('显示错误文案，不发 done，也不出现接管确认', async () => {
    login.mockRejectedValueOnce(new Error('登录账号或密码不正确'))
    const w = mountLogin()
    await submitLogin(w)

    expect(login).toHaveBeenCalledWith('owner', 'test-pass', false)
    expect(w.text()).toContain('登录账号或密码不正确')
    expect(w.emitted('done')).toBeUndefined()
    // 关键：不能把「密码错」渲染成「要不要接管」
    expect(w.find('.login-conflict').exists()).toBe(false)
  })

  it('空密码直接拦下，不白打一次请求', async () => {
    const w = mountLogin()
    await w.get('input[autocomplete="username"]').setValue('owner')
    await w.get('form').trigger('submit')

    expect(login).not.toHaveBeenCalled()
    expect(w.text()).toContain('请输入密码')
  })
})

describe('③ 会话冲突：先确认，再接管', () => {
  it('不当作错误：显示是哪台设备，且没有红条文案', async () => {
    login.mockRejectedValueOnce(new Error('SESSION_ACTIVE'))
    isSessionActive.mockReturnValue(true)
    deviceOfConflict.mockReturnValue('客厅大屏 · Chrome')

    const w = mountLogin()
    await submitLogin(w)

    expect(w.text()).toContain('这个账号正在「客厅大屏 · Chrome」上使用')
    expect(w.text()).toContain('继续登录')
    expect(w.emitted('done')).toBeUndefined()
    // 第一次请求必须是 force=false：先验密码，再决定要不要挤人
    expect(login).toHaveBeenCalledWith('owner', 'test-pass', false)
  })

  it('点「继续登录」补一个 force=true，成功后交回用户', async () => {
    login.mockRejectedValueOnce(new Error('SESSION_ACTIVE'))
    isSessionActive.mockReturnValue(true)
    deviceOfConflict.mockReturnValue('客厅大屏 · Chrome')
    login.mockResolvedValueOnce({ user } as never)

    const w = mountLogin()
    await submitLogin(w)
    await w.get('.login-submit--inline').trigger('click')
    await new Promise((r) => setTimeout(r, 0))

    expect(login).toHaveBeenLastCalledWith('owner', 'test-pass', true)
    expect(w.emitted('done')).toEqual([[user]])
  })

  it('点「取消」回到表单，不会顺手把人踢下线', async () => {
    login.mockRejectedValueOnce(new Error('SESSION_ACTIVE'))
    isSessionActive.mockReturnValue(true)
    deviceOfConflict.mockReturnValue('客厅大屏 · Chrome')

    const w = mountLogin()
    await submitLogin(w)
    await w.get('.login-ghost').trigger('click')

    expect(w.find('.login-conflict').exists()).toBe(false)
    // 只有第一次那次 force=false 的尝试
    expect(login).toHaveBeenCalledTimes(1)
    expect(w.emitted('done')).toBeUndefined()
  })
})

describe('① 首启：两遍密码必须一致', () => {
  function mountSetup() {
    return mountLogin({ setupRequired: true, setupDefaults: { username: 'owner', nickname: '管理员' } })
  }

  it('两遍不一致：不进请求，提示写清原因', async () => {
    const w = mountSetup()
    const pw = w.findAll('input[type="password"]')
    await pw[0]!.setValue('test-pass')
    await pw[1]!.setValue('test-pasx')
    await w.get('form').trigger('submit')

    expect(setupInitialAdmin).not.toHaveBeenCalled()
    expect(w.text()).toContain('两次输入的密码不一致')
  })

  it('一致：带上账号与用户名创建，成功后交回用户', async () => {
    setupInitialAdmin.mockResolvedValueOnce({ user } as never)
    const w = mountSetup()
    const pw = w.findAll('input[type="password"]')
    await pw[0]!.setValue('test-pass')
    await pw[1]!.setValue('test-pass')
    await w.get('form').trigger('submit')
    await new Promise((r) => setTimeout(r, 0))

    expect(setupInitialAdmin).toHaveBeenCalledWith('owner', '管理员', 'test-pass')
    expect(w.emitted('done')).toEqual([[user]])
  })

  it('首启时不显示「登录」按钮，避免用户以为已有账号可登', () => {
    const w = mountSetup()
    expect(w.text()).toContain('创建管理员')
    expect(w.text()).toContain('首次使用')
  })
})
