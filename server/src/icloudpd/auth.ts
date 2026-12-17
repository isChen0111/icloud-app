/**
 * icloudpd 认证流程（网页端输入邮箱/密码/验证码 → 后端桥接 icloudpd 内嵌 webui 服务）
 *
 * 方案（架构文档 §3.1.1，P0 实测校正）：
 *   spawn `icloudpd --username <邮箱> --password-provider webui --mfa-provider webui
 *              --cookie-directory <库cookie目录> --domain cn --auth-only`
 *   → icloudpd 自起内嵌认证服务（监听 0.0.0.0:8080），交互走 HTTP，不依赖 stdin/stdout 管道
 *     （console 方案实测不可行：密码阶段 getpass 直读控制台，管道化进程挂起无提示）
 *   → 后端每 1s GET /status 解析当前阶段（密码表单 / 验证码表单 / 等待中）
 *   → 前端轮询 /api/auth 展示；/api/auth/input 由后端 POST /password 或 /code 转交
 *   → 完成判据：进程退出码 0 + cookie 落盘
 *   → 超时（10 分钟）强制结束。
 *
 * 安全：密码/验证码只经本机回环 HTTP 进入 icloudpd 内存；authSession 只存状态不存明文；
 *       不写日志、不落盘、不做任何持久化。
 */
import { execSync, spawn, spawnSync, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { config } from '../config.js'
import { createLogger } from '../core/logger.js'

const log = createLogger('auth')

export type AuthStage = 'starting' | 'waiting_password' | 'waiting_code' | 'done' | 'error'

export interface AuthSession {
  stage: AuthStage
  /** 提示给前端展示的说明 */
  hint: string
  /** 完成/错误时的信息 */
  message: string
  cookieDir: string
  /** 本次认证所属照片库 id（单交互会话，必须记住归属，避免归错库/删错库） */
  libraryId?: number | null
}

/**
 * 前端轮询视图：会话本体 + 「提交确认中」标志。
 *
 * 为什么需要 pending（2026-11-01 修复「验证码输错后永久转圈」）：
 * 验证码输错时 icloudpd 会把状态退回 NEED_MFA 并附一条错误（authentication.py:285），
 * 也就是「阶段没变、错误文案藏在模板里」。当时前端只靠
 * `阶段变化 || message 非空` 解锁，而错误文案因 HTML 选择器不匹配没解析出来，
 * 两个条件都不成立 → 输入框永远锁死、连关闭按钮都被禁用。
 * pending 由后端直接吐出「这次提交是否已落定」，前端不再靠猜。
 */
export interface AuthStatusView extends AuthSession {
  /** true = 已提交、正在等 icloudpd 确认；false = 本次提交已落定（可再次输入） */
  pending: boolean
}

/** icloudpd 内嵌 webui 服务（waitress 默认端口，实测 0.0.0.0:8080） */
const WEBUI_PORT = 8080
const WEBUI_BASE = `http://127.0.0.1:${WEBUI_PORT}`
/** 服务就绪/请求超时 */
const HTTP_TIMEOUT_MS = 3000
/** 状态轮询间隔 */
const POLL_INTERVAL_MS = 1000
/** 认证超时（架构文档 §3.1.1） */
const AUTH_TIMEOUT_MS = 10 * 60 * 1000

/** 当前认证会话（同一时间只允许一个：8080 端口是真实资源冲突） */
let session: AuthSession | null = null
let proc: ChildProcess | null = null
let authTimer: NodeJS.Timeout | null = null
let pollTimer: NodeJS.Timeout | null = null

/** 新建认证会话（导出供单元测试设置 session） */
export function newSession(
  cookieDir: string,
  stage: AuthStage,
  hint: string,
  libraryId: number | null = null,
): AuthSession {
  session = { stage, hint, message: '', cookieDir, libraryId }
  return session
}

/** 当前认证会话所属库 id；没有会话或会话未绑定库时返回 null */
export function currentAuthLibraryId(): number | null {
  return session?.libraryId ?? null
}

/** 认证会话是否处于「占用 8080 端口」的活跃阶段 */
export function isAuthStageBusy(stage: AuthStage | undefined | null): boolean {
  return stage === 'starting' || stage === 'waiting_password' || stage === 'waiting_code'
}

/** 当前（或指定）库是否有活跃认证：认证只阻塞所属库的操作，其他库照常 */
export function isAuthBusyForLibrary(libraryId: number | null): boolean {
  if (!session || !isAuthStageBusy(session.stage)) return false
  if (libraryId === null || session.libraryId == null) return true
  return session.libraryId === libraryId
}

/** 认证活跃中（任意库） */
export function isAnyAuthBusy(): boolean {
  return session !== null && isAuthStageBusy(session.stage)
}

/**
 * 从 /status 或提交响应提取错误文本，没有则返回 undefined。
 *
 * 覆盖 icloudpd 的四种真实渲染（2026-11-01 对照模板逐条核对；之前只认前两种，
 * 而「验证码错误」走的正是第三种，导致错误文案永远解析不到）：
 *   ① password.html / code.html 的 bootstrap alert（历史写法，保留兼容）
 *   ② htmx hx-target-error 的 #toast-content
 *   ③ code.html / no_input.html 的 `<div class="fw-bold">{{ error }}</div>`（实际走的路径）
 *   ④ auth_error.html 的 `<label class="form-label">Wrong …</label>`（提交被拒 400）
 */
export function extractError(html: string): string | undefined {
  const clean = (s: string): string =>
    s
      .replace(/<[^>]+>/g, '')
      .replace(/&nbsp;/g, ' ')
      .trim()
  // ① 表单上的 bootstrap alert（如「Incorrect password」）
  const alert = html.match(/<div[^>]*class="[^"]*\balert\b[^"]*"[^>]*>([\s\S]*?)<\/div>/i)
  if (alert) {
    const text = clean(alert[1])
    if (text) return text
  }
  // ② htmx hx-target-error 渲染的 #toast-content
  const toast = html.match(/id="toast-content"[^>]*>([\s\S]*?)<\/div>/i)
  if (toast) {
    const text = clean(toast[1])
    if (text) return text
  }
  // ③ code.html / no_input.html：错误放在 list-group 里的 fw-bold 块
  const bold = html.match(/<div[^>]*class="[^"]*\bfw-bold\b[^"]*"[^>]*>([\s\S]*?)<\/div>/i)
  if (bold) {
    const text = clean(bold[1])
    // no_input.html 的 fw-bold 里混着「No input is needed」等状态文案，只有以这些词开头才算错误
    if (
      text &&
      !/^(No input is needed|Photos Download|Global Configuration|Last Message|Waiting)/i.test(text)
    )
      return text
  }
  // ④ auth_error.html：Wrong Two-Factor Code / Wrong password …
  const wrong = html.match(/<label[^>]*>\s*(Wrong\b[\s\S]*?)<\/label>/i)
  if (wrong) {
    const text = clean(wrong[1])
    if (text) return text
  }
  return undefined
}

/** GET /status，解析当前需要什么输入；服务未就绪返回 null */
async function webuiStatus(): Promise<{ kind: 'password' | 'code' | 'other'; error?: string } | null> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), HTTP_TIMEOUT_MS)
  try {
    const res = await fetch(`${WEBUI_BASE}/status`, { signal: controller.signal })
    if (!res.ok) return { kind: 'other' }
    const html = await res.text()
    if (/name="password"/.test(html)) return { kind: 'password', error: extractError(html) }
    if (/name="code"/.test(html)) return { kind: 'code', error: extractError(html) }
    return { kind: 'other' }
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/** 轮询 webui 状态 → 同步到 session（进程退出或会话结束后停止） */
function startPolling(): void {
  stopPolling()
  pollTimer = setInterval(async () => {
    if (!session || session.stage === 'done' || session.stage === 'error') {
      stopPolling()
      return
    }
    const status = await webuiStatus()
    if (!session) return
    // 校验确认超时兜底：提交后长时间无进展（如 webui 校验卡死）→ 判失败解锁，防永久转圈。
    // 注意必须放在「服务未就绪」的提前 return 之前：webui 挂掉时 status 恒为 null，
    // 若放在后面这条兜底永远不会执行，前端会一直转圈。
    if (submitPending && Date.now() - submitPendingSince > SUBMIT_PENDING_TIMEOUT_MS) {
      session.stage = 'error'
      session.message = '凭据校验超时（120 秒无进展），已停止。请关闭后重新链接'
      // 用 teardown 而不是只停止轮询：判失败后进程已无意义，留着会继续占 8080，
      // 导致下一次「重新链接」起不来（killResidualIcloudpd 虽然能兜，但没必要让它当常态）
      teardownAuthProcess()
      return
    }
    if (status === null) {
      // 服务未就绪：保持当前阶段，不打扰前端
      return
    }
    if (status.kind === 'password') {
      session.stage = 'waiting_password'
      session.hint = '请输入 Apple ID 密码（凭据仅本次使用，保存在本机 cookie 中）'
      // 进入密码输入阶段 = 上一提交已确认（解锁防重窗口，允许本次输入）
      submitPending = false
      if (status.error) session.message = status.error
    } else if (status.kind === 'code') {
      session.stage = 'waiting_code'
      session.hint = '请输入发送到设备的验证码（Apple 双重验证）'
      // 进入验证码输入阶段 = 密码校验已确认（解锁防重窗口，验证码才能提交成功）
      submitPending = false
      if (status.error) {
        session.message = status.error
      }
    } else {
      // NO_INPUT_NEEDED / 校验中：等进程退出判定。校验中保持 submitPending（拒绝重复提交）
      session.hint = '正在校验凭据，请稍候…'
    }
  }, POLL_INTERVAL_MS)
}

function stopPolling(): void {
  if (pollTimer) {
    clearInterval(pollTimer)
    pollTimer = null
  }
}

/** cookie 是否已落盘（存在非 .session 的 cookie 文件） */
export function cookieExists(cookieDir: string): boolean {
  try {
    return fs.readdirSync(cookieDir).some((f) => f.endsWith('.session') === false && !f.startsWith('.'))
  } catch {
    return false
  }
}

/**
 * 清理「半成品」cookie 残留：目录里只剩 <账号>.session、没有主 cookie 文件。
 *
 * 失效链路（2026-11-03 排查「未登录却能同步、日志直接从验证码开始」）：
 *   认证中途失败/取消 → icloudpd 已经写下 .session、但主 cookie 没写成 →
 *   目录里留下孤零零的 .session。而 icloudpd 启动时只要看到 .session 就会拿它
 *   恢复会话（这一步不需要密码），于是下一次认证/同步直接从「输入验证码」开始。
 *   cookieExists() 的判据（必须有主 cookie）本身是对的，所以库状态仍显示未链接——
 *   状态与行为就此分裂：界面说没登录，icloudpd 却在续一个半截会话。
 *
 * 只删「没有主 cookie 陪跑」的 .session：主 cookie 完整时 .session 是正常续期凭据，
 * 删掉会逼 icloudpd 重新走完整登录，属于帮倒忙。
 */
export function cleanStaleSessionFiles(cookieDir: string): string[] {
  let names: string[]
  try {
    names = fs.readdirSync(cookieDir)
  } catch {
    return [] // 目录不存在 = 没有可清理的东西
  }
  if (names.some((f) => !f.endsWith('.session') && !f.startsWith('.'))) return []
  const stale = names.filter((f) => f.endsWith('.session'))
  const removed: string[] = []
  for (const name of stale) {
    try {
      fs.rmSync(path.join(cookieDir, name), { force: true })
      removed.push(name)
    } catch (err) {
      log.warn(`[auth] 清理残留 session 失败 ${name}：${(err as Error).message}`)
    }
  }
  if (removed.length > 0) {
    log.warn(
      `[auth] 已清理 ${removed.length} 个半成品 session 文件（无主 cookie，避免 icloudpd 直接跳验证码）`,
    )
  }
  return removed
}

/**
 * 清理占用 8080 端口的残留 icloudpd 进程：
 * 后端被强杀/重启时，旧 icloudpd 子进程（--auth-only 内嵌服务）可能变成孤儿继续监听 8080。
 * 只杀进程名含 icloudpd 的（本模块专用服务），不动其他程序。
 */
function killResidualIcloudpd(): void {
  try {
    const out = execSync('netstat -ano -p tcp', { encoding: 'utf8' }) as string
    const line = out.split(/\r?\n/).find((l) => new RegExp(`:${WEBUI_PORT}\\s+.*LISTENING`).test(l))
    if (!line) return
    const pid = Number.parseInt(line.trim().split(/\s+/).pop() ?? '', 10)
    if (!Number.isFinite(pid) || pid <= 0) return
    const task = execSync(`tasklist /FI "PID eq ${pid}" /FO CSV /NH`, { encoding: 'utf8' }) as string
    if (/icloudpd/i.test(task)) {
      spawnSync('taskkill', ['/F', '/PID', String(pid)])
      log.warn(`[auth] 已清理占用 ${WEBUI_PORT} 的残留 icloudpd 进程（PID ${pid}）`)
    }
  } catch {
    // 无监听/无权限/命令不可用：忽略（后续 spawn 失败会有退出码兜底）
  }
}

/** 认证会话的可选钩子 */
export interface StartAuthOptions {
  /**
   * 认证成功（进程 exit 0 且 cookie 落盘）时**立即**回调，用于把库状态落为已认证。
   *
   * 为什么放在这里而不是靠前端轮询（2026-11-03 修复「认证成功仍显示未链接」）：
   * 旧实现把写 auth_status 的动作放在 GET /api/auth 里，由前端轮询触发；
   * 而 POST /api/auth/cancel 会清掉库 id 记录 —— 用户在 done 被轮询到之前关掉面板，
   * 这次认证就永远不会被标记为已链接（cookie 完整，界面却一直「未链接」）。
   * 进程退出是认证结果的唯一权威时刻，写库必须挂在这里。
   */
  onSuccess?: () => void
  /** 认证归属库 id：单交互会话记住它，切库不会停认证，也不会把状态写到别的库 */
  libraryId?: number | null
}

/** 当前会话的成功回调（进程 exit 事件里取用） */
let successHandler: (() => void) | null = null

/** 开始认证（auth-only，仅换 cookie 不下载） */
export function startAuth(username: string, cookieDir: string, options: StartAuthOptions = {}): AuthSession {
  // 已存在会话则先清理
  stopAuth()
  submitPending = false
  // 清理端口残留：后端异常退出/重启时，旧 icloudpd 子进程可能变孤儿继续占着 8080，
  // 新认证若不清理会连上旧会话（如旧验证码表单），表现为「没输密码就跳到验证码」
  killResidualIcloudpd()

  fs.mkdirSync(cookieDir, { recursive: true })
  // 清掉上一次中断留下的半成品 .session：否则 icloudpd 会拿它续会话，直接跳到验证码
  cleanStaleSessionFiles(cookieDir)
  successHandler = options.onSuccess ?? null
  // starting = 内嵌认证服务尚未就绪：前端只展示「正在启动」，不出现密码/验证码输入框
  const s = newSession(cookieDir, 'starting', '正在启动认证服务…', options.libraryId ?? null)
  session = s

  const args = [
    '--username',
    username,
    '--password-provider',
    'webui',
    '--mfa-provider',
    'webui',
    '--cookie-directory',
    cookieDir,
    '--domain',
    'cn',
    '--auth-only',
  ]
  const child = spawn(config.icloudpdExe, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  proc = child

  // 捕获日志（仅排查用，不写入任何业务日志）
  child.stdout.on('data', () => {})
  child.stderr.on('data', () => {})

  child.on('error', (err) => {
    // R-09 修复（2026-10-28）：只处理「当前进程」的事件。
    // 取消后立刻重连时，旧进程的事件会晚一步到达；没有这层归属校验，
    // 旧进程的 error/exit 会篡改新会话的状态、甚至停掉新会话的轮询。
    if (proc !== child) return
    if (!session) return
    session.stage = 'error'
    session.message = `无法启动 icloudpd：${err.message}`
    // 进程都没起来，轮询与 10 分钟超时定时器没有继续存在的意义，一并收摊
    teardownAuthProcess()
  })
  child.on('exit', (code) => {
    if (proc !== child) return // R-09：旧进程迟到的事件不得影响新会话（见上方注释）
    applyAuthExit(code, successHandler)
  })

  // 等内嵌服务起来后开始轮询状态
  startPolling()

  authTimer = setTimeout(() => onAuthTimeout(), AUTH_TIMEOUT_MS)

  return s
}

/**
 * 认证超时处理（抽出为独立函数便于单元测试，审查 P3e）：
 * 先标记 error（前端轮询能读到"认证超时"文案），再清理进程/轮询；
 * 不能先 stopAuth()（session 会被置 null，超时文案变成死代码永不生效）。
 * teardownAuthProcess 保留 session 引用：error 状态供前端轮询读取。
 */
export function onAuthTimeout(): void {
  // 审查 C-14 ①：已经收敛到终态就不要再改写文案。
  // done 早就有保护；error 以前没有 —— 而 error 往往带着更准确的原因（密码错误 code=1、
  // 进程退出没落 cookie、提交超时），被一句「认证超时（10 分钟）」盖掉会让用户
  // 完全按错误方向排查（以为是网络慢，其实密码错了）。
  // 这道保护和「进程退出时清掉定时器」是双保险：定时器该清的地方清，万一被别的
  // 路径触发（比如停进程时的竞态），也不会抹掉真实原因。
  if (session && session.stage !== 'done' && session.stage !== 'error') {
    session.stage = 'error'
    session.message = '认证超时（10 分钟），请重试'
  }
  teardownAuthProcess()
}

/**
 * 认证进程退出后的状态收敛（审查 C-14）。抽成独立函数便于单测：
 * 归属校验（`proc !== child`）留在调用处 —— 那是「这个事件属于哪个进程」的问题；
 * 这里只回答「当前会话该收敛成什么」。
 *
 * 三条出口：
 *   code=0 且有 cookie → done
 *   code=0 但没 cookie → error（旧实现两个分支都不进，stage 永远停在 waiting_code，
 *                        轮询停了、进程也没了，前端就地永久转圈且无任何文案）
 *   code≠0            → error（带 code 便于按「密码错误 / 限流 / 端口占用」排查）
 *
 * 无论哪条都先无条件清掉 10 分钟超时定时器：进程已经没了，超时监管没有意义，
 * 留着只会在 10 分钟后把准确的失败原因改写成「认证超时」（C-14 ①）。
 */
export function applyAuthExit(code: number | null, onSuccess?: (() => void) | null): void {
  stopPolling()
  if (authTimer) {
    clearTimeout(authTimer)
    authTimer = null
  }
  proc = null
  if (!session) {
    successHandler = null
    return
  }
  if (code === 0 && cookieExists(session.cookieDir)) {
    session.stage = 'done'
    session.message = '认证成功，cookie 已保存'
    // F1：认证成功立即落库（写 auth_status='authed'），不等前端轮询。
    // 回调异常不能影响状态收敛——cookie 已经落盘，认证本身是成功的，
    // 兜底还有 GET /api/auth 那层，这里只记日志。
    if (onSuccess) {
      try {
        onSuccess()
      } catch (err) {
        log.warn(`[auth] 认证成功回调执行失败：${(err as Error).message}`)
      }
    }
  } else if (code === 0) {
    session.stage = 'error'
    session.message =
      '认证进程已退出，但没有生成 cookie。请关闭后重新链接（若刚在设备上点了「允许」，可直接重试）'
  } else if (session.stage !== 'done') {
    session.stage = 'error'
    session.message = `icloudpd 认证退出（code=${code}）。常见原因：密码错误 / Apple 临时限流 / 认证服务端口被占用`
  }
  // 一次性钩子：无论成功失败，这一轮都结束了
  successHandler = null
}

/** 提交防重锁：同一时刻只处理一次提交，避免并发/连点造成重复发验证请求（用户手机重复收到验证码） */ let inputLock = false
/**
 * 提交确认窗口：提交后置 true，轮询确认「需要新输入（密码/验证码错误）或进入下一步」才解锁。
 * 校验中（webui 显示 NO_INPUT_NEEDED）保持锁定——即使前端异常连发两次，第二次也会被拒，
 * 杜绝 Apple 重复收到登录提交、重复弹「允许」验证。
 */
let submitPending = false
/** 提交确认窗口起始时间（用于校验超时兜底） */
let submitPendingSince = 0
/** 校验确认最长等待：超过即判失败并解锁，防前端/后端永久转圈 */
const SUBMIT_PENDING_TIMEOUT_MS = 120 * 1000

/** 会话 + 提交状态的整体视图（session 为空时返回 null） */
function view(): AuthStatusView | null {
  return session ? { ...session, pending: submitPending } : null
}

/** 向 icloudpd 内嵌服务提交密码 / 验证码（按当前阶段选择端点） */
export async function sendAuthInput(value: string): Promise<AuthStatusView | null> {
  if (inputLock || submitPending) {
    if (submitPending) log.warn('[auth] 忽略重复提交（校验确认中，防止重复触发验证请求）')
    return view()
  }
  inputLock = true
  try {
    if (!session || session.stage === 'done' || session.stage === 'error') {
      return view()
    }
    const isCode = session.stage === 'waiting_code'
    // 清掉上一轮的残留错误（如「验证码错误」），否则重新提交正确凭据后错误文案仍会挂在界面上
    session.message = ''
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), HTTP_TIMEOUT_MS)
    try {
      const resp = await fetch(`${WEBUI_BASE}${isCode ? '/code' : '/password'}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ [isCode ? 'code' : 'password']: value }),
        signal: controller.signal,
      })
      // 提交响应里带错误提示（如密码/验证码不正确）→ 立即报错并解锁，前端可重输
      const errText = extractError(await resp.text())
      if (errText) {
        if (session) {
          session.stage = isCode ? 'waiting_code' : 'waiting_password'
          session.message = errText
        }
        submitPending = false
      } else {
        // 无错误：进入确认窗口（轮询确认进入下一步或报错才解锁）
        submitPending = true
        submitPendingSince = Date.now()
      }
    } catch (err) {
      if (session) {
        session.stage = 'error'
        session.message = `提交失败：${(err as Error).message}`
      }
    } finally {
      clearTimeout(timer)
    }
    return view()
  } finally {
    inputLock = false
  }
}

/** 查询当前认证状态（前端轮询）；pending 反映「本次提交是否还在等 icloudpd 确认」 */
export function authStatus(): AuthStatusView | null {
  return view()
}

/** 停止/清理当前认证进程（取消认证、换库、超时）。
 *  PyInstaller 打包的 exe 会派生真实子进程，仅 kill 父进程会残留；
 *  故用 taskkill /T 杀整个进程树（Windows）。 */
export function stopAuth(): void {
  teardownAuthProcess()
  session = null
}

/** 删库时调用：只停止属于该库的认证会话，避免删掉目录后进程还在写 cookie */
export function stopAuthForLibrary(libraryId: number): void {
  if (session?.libraryId === libraryId) stopAuth()
}

/**
 * 清理认证进程/轮询/防重锁，但保留 session 引用（审查 P3e）：
 * 认证超时场景需先设置 error 状态供前端轮询读取，再清理进程；
 * 若先 stopAuth()（session=null），随后的 `if (session)` 恒为 false，超时文案永不生效。
 */
function teardownAuthProcess(): void {
  if (authTimer) {
    clearTimeout(authTimer)
    authTimer = null
  }
  stopPolling()
  submitPending = false
  // 取消/超时/重启会话都属于「这一轮不再有结果」：成功回调一并作废，
  // 否则下一次会话的 exit 事件可能拿到上一轮残留的钩子（写错库的状态）
  successHandler = null
  if (proc && !proc.killed) {
    const pid = proc.pid
    // 同步等待 taskkill 完成：确保旧进程彻底退出后再 spawn 新的，
    // 否则两次认证会留下孤儿进程（都占 8080 / 状态错乱）
    try {
      const r = spawnSync('taskkill', ['/F', '/T', '/PID', String(pid)], {
        windowsHide: true,
        stdio: 'ignore',
      })
      if (r.status !== 0 && !proc.killed) {
        proc.kill() // taskkill 失败时退回普通 kill
      }
    } catch {
      proc.kill()
    }
  }
  proc = null
}

/**
 * 会话有效性巡检（auth-only 快速跑一次）：
 * 返回 true = cookie 有效；false = 会话过期/异常，需要重新链接。
 * username 取库的 account（auth-only 需真实账号建立会话，有 cookie 时不要求密码）。
 * 注：此处仍用 console provider —— 有有效 cookie 时认证直接通过、无需输入；
 *     无 cookie 时会卡在密码提示，靠 30s 超时 kill 判定为无效（不会产生交互）。
 *
 * ⚠️ 当前无调用方（2026-10-28，R-10）：sync.ts 原先在启动同步前调它做「预检」，
 * 但它会与主同步进程抢写同一个 cookie 目录（两边都回写 session token），
 * 且不受取消控制（取消同步只杀主进程，它仍在后台跑到 30s 超时），结果还可能
 * 覆盖主进程给出的更准确判断，因此已移除该调用。函数保留给未来的「启动时巡检 / 定时巡检」。
 * 使用前提：同一 cookie 目录上不能同时有另一个 icloudpd 在跑。
 */
export function checkAuthValid(
  username: string,
  cookieDir: string,
): Promise<{ valid: boolean; message: string }> {
  return new Promise((resolve) => {
    if (!fs.existsSync(path.join(cookieDir))) {
      resolve({ valid: false, message: '无 cookie 目录，尚未认证' })
      return
    }
    const child = spawn(
      config.icloudpdExe,
      [
        '--username',
        username,
        '--password-provider',
        'console',
        '--mfa-provider',
        'console',
        '--cookie-directory',
        cookieDir,
        '--domain',
        'cn',
        '--auth-only',
      ],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    )
    let out = ''
    child.stdout.on('data', (d: Buffer) => (out += d.toString('utf8')))
    child.stderr.on('data', (d: Buffer) => (out += d.toString('utf8')))
    // 审查 P3f：超时用 taskkill /T 杀整个进程树（PyInstaller 有真实子进程，
    // 仅 child.kill() 会残留孤儿进程卡在密码提示等待输入）
    const timer = setTimeout(() => {
      try {
        if (child.pid) {
          spawnSync('taskkill', ['/F', '/T', '/PID', String(child.pid)], {
            windowsHide: true,
            stdio: 'ignore',
          })
        }
      } catch {
        child.kill()
      }
    }, 30_000)
    child.on('error', () => {
      clearTimeout(timer)
      resolve({ valid: false, message: 'icloudpd 启动失败' })
    })
    child.on('exit', (code) => {
      clearTimeout(timer)
      if (code === 0 && cookieExists(cookieDir)) {
        resolve({ valid: true, message: '会话有效' })
      } else {
        resolve({
          valid: false,
          message: `会话无效（code=${code}）${/expired|invalid|401|失效/i.test(out) ? '：cookie 已过期' : ''}`,
        })
      }
    })
  })
}
