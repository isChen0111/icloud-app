/**
 * icloudpd 同步状态机单元测试（审查 P3a/P3b）：
 * - P3a：进程 exit 后 error 是终态——具体文案不被通用异常覆盖；
 * - P3b：索引重试耗尽后置 error 并杀进程，后续 exit 0 不得翻转 done。
 *
 * 直接调用抽出的 handleSyncExit / handleLine（sync.ts 导出），不 spawn 真实进程：
 * killProcess 仅在 proc 非空时执行 taskkill，测试中 proc 恒为 null，无副作用。
 * meta.db 指向临时目录，避免 handleSyncExit 正常路径的 touchLibrarySync 污染真实注册表。
 */
import { afterEach, beforeEach } from 'node:test'
import { testInLibrary as test } from '../test-utils/libraryScope.js'
import { stubNoResidualSyncProcessesForTest } from '../test-utils/syncProcessGuard.js'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import type { LibraryRow } from '../db/libraries.js'

// 隔离 meta.db：必须在 sync.js 之前改 config.metaDbPath。
// getMetaDb() 是懒加载单例（首次调用才建库），此处改动早于任何取用者，等效于换了一个注册表。
// 2026-11-01 起不再支持 META_DB_PATH 环境变量，测试改为直接改配置字段（与 scan/migrate 测试一致）。
const { config } = await import('../config.js')
config.metaDbPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'icloud-sync-test-')), 'meta.db')

const {
  handleSyncExit,
  handleLine,
  clearTimers,
  resetRetries,
  startSync,
  isSyncBusy,
  cancelSync,
  checkSyncStall,
  disposeSyncLibrary,
} = await import('./sync.js')
const { getMetaDb, getLibraryById } = await import('../db/libraries.js')
const { getSyncRuntime, upsertRunningSyncRuntime } = await import('../db/syncRuntime.js')
const {
  hydrateInterruptedSyncForLibrary,
  resetSyncProcessGuardForTest,
  setSyncProcessGuardDefaultDepsForTest,
} = await import('./syncProcessGuard.js')
const { syncStateOf, resetSyncState } = await import('./state.js')
const { startLocalImport } = await import('../import/index.js')
const { libraryPathsOf } = await import('../core/libraryRuntime.js')
const { acquireLibraryOperation, libraryOperationHolder, resetLibraryOperationLeasesForTest } =
  await import('../core/libraryOperationLease.js')
const { currentWatcherGeneration, isWatcherActive, startWatcher, stopWatcher } =
  await import('../scanner/watcher.js')
const { closeDbFor } = await import('../db/index.js')

// 默认隔离系统进程表：避免普通 startSync 用例真的起 PowerShell 查全局进程（CI 上会超时）
// 需要模拟残留进程的用例在用例内部用 setSyncProcessGuardDefaultDepsForTest 覆盖
beforeEach(() => {
  stubNoResidualSyncProcessesForTest()
})

// 重试路径会挂 60s retryTimer、retries 为模块级计数：每个用例后清理，
// 避免测试进程被残留 timer 拖住不退出、以及重试计数跨用例泄漏
afterEach(() => {
  clearTimers()
  resetSyncState(0)
  resetSyncState(999)
  resetRetries()
  resetSyncProcessGuardForTest()
  getMetaDb().exec('DELETE FROM sync_runtime')
  resetLibraryOperationLeasesForTest()
})

const lib: LibraryRow = {
  id: 999,
  name: 'test-lib',
  library_root: 'C:\\tmp\\lib999',
  cache_dir: 'C:\\tmp\\cache999',
  cookie_dir: 'C:\\tmp\\cookie999',
  account: 'test@example.com',
  auth_status: 'authed',
  last_sync_at: null,
  created_at: new Date().toISOString(),
  until_found: 20,
  recent_limit: 0,
  detail_cache_days: 90,
  owner_user_id: 1,
}

test('disposeSyncLibrary：释放运行时并清空该库同步状态', () => {
  resetSyncState(lib.id)
  syncStateOf(lib.id).status = 'error'
  syncStateOf(lib.id).message = '残留错误'
  disposeSyncLibrary(lib.id)
  const state = syncStateOf(lib.id)
  assert.equal(state.status, 'idle')
  assert.equal(state.message, '')
})

test('handleSyncExit：正常退出 0 → done + 完成时间', () => {
  resetSyncState(lib.id)
  syncStateOf(lib.id).status = 'running'
  handleSyncExit(0, lib)
  assert.equal(syncStateOf(lib.id).status, 'done')
  assert.equal(syncStateOf(lib.id).message, '同步完成')
  assert.ok(syncStateOf(lib.id).finishedAt, '应记录完成时间')
})

test('handleLine + handleSyncExit：列表数量不一致告警 + exit 0 → error 而非 done（1.37.0 护栏）', () => {
  resetSyncState(lib.id)
  syncStateOf(lib.id).status = 'running'
  handleLine(
    "2026-12-28 01:00:00 WARNING  iCloud counts 3 items in the library but listed 1. Asking again where the listing ended and at the last counted position returned nothing new, so the run goes on as complete, but the counts still don't match",
    lib.id,
  )
  handleSyncExit(0, lib)
  const state = syncStateOf(lib.id)
  assert.equal(state.status, 'error')
  assert.equal(state.errorKind, 'unknown')
  assert.match(state.message, /云端列表不完整/)
  assert.match(state.message, /继续拉取/)
})

test('resetRetries：上一轮的列表告警不污染下一轮正常退出', () => {
  resetSyncState(lib.id)
  syncStateOf(lib.id).status = 'running'
  handleLine("iCloud counts 5 items in the library but listed 3; the counts still don't match", lib.id)
  resetRetries(lib.id)
  handleSyncExit(0, lib)
  assert.equal(syncStateOf(lib.id).status, 'done')
})

test('handleSyncExit：非零退出 → error + 带退出码与继续拉取文案', () => {
  resetSyncState(lib.id)
  syncStateOf(lib.id).status = 'running'
  handleSyncExit(2, lib)
  assert.equal(syncStateOf(lib.id).status, 'error')
  assert.equal(syncStateOf(lib.id).errorKind, 'unknown')
  assert.match(syncStateOf(lib.id).message, /icloudpd 异常退出（code=2）/)
  assert.match(syncStateOf(lib.id).message, /请稍后点击「继续拉取」/)
})

test('handleSyncExit：cancelled → 不覆盖状态', () => {
  resetSyncState(lib.id)
  syncStateOf(lib.id).status = 'cancelled'
  syncStateOf(lib.id).message = '任务已取消'
  handleSyncExit(0, lib)
  assert.equal(syncStateOf(lib.id).status, 'cancelled')
  assert.equal(syncStateOf(lib.id).message, '任务已取消')
})

test('handleSyncExit：waiting_retry → 不覆盖（重试定时器已接管）', () => {
  resetSyncState(lib.id)
  syncStateOf(lib.id).status = 'waiting_retry'
  syncStateOf(lib.id).message = '等待重试'
  handleSyncExit(0, lib)
  assert.equal(syncStateOf(lib.id).status, 'waiting_retry')
  assert.equal(syncStateOf(lib.id).message, '等待重试')
})

test('handleSyncExit：error 终态不被 exit 0 覆盖（P3a）', () => {
  resetSyncState(lib.id)
  syncStateOf(lib.id).status = 'error'
  syncStateOf(lib.id).message = 'iCloud 会话已过期，请重新链接后再同步'
  syncStateOf(lib.id).finishedAt = '2026-10-18T00:00:00.000Z'
  handleSyncExit(0, lib)
  assert.equal(syncStateOf(lib.id).status, 'error')
  assert.equal(syncStateOf(lib.id).message, 'iCloud 会话已过期，请重新链接后再同步')
  assert.equal(syncStateOf(lib.id).finishedAt, '2026-10-18T00:00:00.000Z', '具体文案/时间不得被 exit 覆盖')
})

test('handleSyncExit：error 终态不被非零 exit 覆盖（P3a）', () => {
  resetSyncState(lib.id)
  syncStateOf(lib.id).status = 'error'
  syncStateOf(lib.id).message = 'iCloud 索引长时间未就绪（已重试 5 次），请稍后再试'
  handleSyncExit(1, lib)
  assert.equal(syncStateOf(lib.id).status, 'error')
  assert.equal(syncStateOf(lib.id).message, 'iCloud 索引长时间未就绪（已重试 5 次），请稍后再试')
})

test('handleSyncExit：旧进程迟到的 exit 不归它管（审查 C-04）', () => {
  resetSyncState(lib.id)
  syncStateOf(lib.id).status = 'running'
  syncStateOf(lib.id).message = '全量拉取开始…'

  // 模拟「取消后立刻再点同步」：旧进程已被 taskkill，proc 已被新进程接管；
  // 但 libuv 的 exit 事件可能在新任务启动之后才送达。此时 proc !== child，
  // 旧事件的终态写入必须被丢弃，否则新任务会被写成 error（用户看到 error 再点一次
  // 就出现两个 icloudpd 同时写同一库目录）。
  const staleChild = { pid: 111 } as unknown as Parameters<typeof handleSyncExit>[2]
  handleSyncExit(1, lib, staleChild)

  assert.equal(syncStateOf(lib.id).status, 'running', '旧进程的退出不得改写当前任务状态')
  assert.equal(syncStateOf(lib.id).message, '全量拉取开始…')
})

test('handleSyncExit：不传 child 时保持原行为（向后兼容与已有用例）', () => {
  resetSyncState(lib.id)
  syncStateOf(lib.id).status = 'running'
  handleSyncExit(0, lib)
  assert.equal(syncStateOf(lib.id).status, 'done')
})

test('handleLine：索引未就绪自动重试 → 计数递增、状态 waiting_retry、带 retryAt', () => {
  resetSyncState(lib.id)
  syncStateOf(lib.id).status = 'running'
  handleLine('INFO has not finished indexing yet, waiting 5 minutes', lib.id)
  const state = syncStateOf(lib.id)
  assert.equal(state.status, 'waiting_retry')
  assert.match(state.message, /第 1\/5 次/)
  assert.equal(state.retryAttempt, 1)
  assert.equal(state.retryMax, 5)
  assert.ok(state.retryAt, '应给出 retryAt 供前端倒计时')
})

test('handleLine：重试耗尽（5 次后）→ error + 完成时间（P3b）', () => {
  resetSyncState(lib.id)
  syncStateOf(lib.id).status = 'running'
  // 前 5 次：每次命中后状态为 waiting_retry，模拟重试定时器触发后回到 running
  for (let i = 0; i < 5; i++) {
    handleLine('has not finished indexing', lib.id)
    assert.equal(syncStateOf(lib.id).status, 'waiting_retry', `第 ${i + 1} 次应进入等待重试`)
    syncStateOf(lib.id).status = 'running'
  }
  // 第 6 次（重试耗尽）：retries=5 不再 < MAX_RETRIES → error + 杀进程
  handleLine('has not finished indexing', lib.id)
  assert.equal(syncStateOf(lib.id).status, 'error')
  assert.match(syncStateOf(lib.id).message, /已重试 5 次/)
  assert.ok(syncStateOf(lib.id).finishedAt, '耗尽后应记录完成时间')
})

test('handleLine：重试耗尽后进程自行退出 0 → 不翻转 done（P3b 关键回归）', () => {
  resetSyncState(lib.id)
  syncStateOf(lib.id).status = 'running'
  for (let i = 0; i < 5; i++) {
    handleLine('has not finished indexing', lib.id)
    syncStateOf(lib.id).status = 'running'
  }
  handleLine('has not finished indexing', lib.id)
  assert.equal(syncStateOf(lib.id).status, 'error')
  // 进程随后自行退出 0（如后台下载恰好完成）：不得 error→done 翻转、不得更新 last_sync_at
  handleSyncExit(0, lib)
  assert.equal(syncStateOf(lib.id).status, 'error', 'error 终态不得被 exit 0 翻转为 done')
  assert.match(syncStateOf(lib.id).message, /已重试 5 次/)
})

test('handleLine：会话失效输出 → error + 过期文案 + 不自动重试', () => {
  resetSyncState(lib.id)
  syncStateOf(lib.id).status = 'running'
  handleLine('ERROR: Authentication required. Please log in again.', lib.id)
  const state = syncStateOf(lib.id)
  assert.equal(state.status, 'error')
  assert.equal(state.errorKind, 'auth')
  assert.equal(state.retryAttempt, 0)
  assert.match(state.message, /会话已过期/)
  assert.match(state.message, /继续拉取/)
})

test('handleLine：真实带时间戳日志推进阶段文案，Downloaded 才计入已下载', () => {
  resetSyncState(lib.id)
  const state = syncStateOf(lib.id)
  state.status = 'running'
  state.phase = 'downloading'
  state.message = '全量拉取开始…'

  handleLine('2026-12-25 12:30:40 DEBUG    Looking up all photos and videos...', lib.id)
  assert.equal(state.message, '正在读取 iCloud 照片列表…')

  handleLine(
    '2026-12-25 12:32:18 DEBUG    Downloading F:\\Agent Program\\icloud-app\\d...toLib\\lib1\\icloud\\2025\\02\\24\\IMG_1025.MOV...',
    lib.id,
  )
  assert.equal(state.message, '正在下载 IMG_1025.MOV…')
  assert.equal(state.downloaded, 0, '开始下载一行不提前计入已下载')

  handleLine(
    '2026-12-25 12:36:00 INFO     Downloaded F:\\Agent Program\\icloud-app\\icloud-app\\data\\PhotoLib\\lib1\\icloud\\2025\\02\\24\\IMG_1025.MOV',
    lib.id,
  )
  assert.equal(state.downloaded, 1)
  assert.equal(state.message, '已下载 1 项')
})

/* ============ 2026-12-24：瞬时网络错误自动重试（2 次：30s / 1m）+ 恢复统一全量 ============ */

function startRunningSync(downloaded: number, kind: 'full' | 'inc' = 'full'): void {
  resetSyncState(lib.id)
  const state = syncStateOf(lib.id)
  state.status = 'running'
  state.phase = 'downloading'
  state.libraryId = lib.id
  state.kind = kind
  state.downloaded = downloaded
}

/** 模拟一次非零退出前的网络异常输出（不 spawn 真实进程） */
function failWithNetworkLog(): void {
  handleLine('ConnectionResetError: [Errno 104] Connection reset by peer', lib.id)
  handleSyncExit(1, lib)
}

test('网络异常：自动重试 2 次（间隔均为 30s），恢复统一转全量补漏', () => {
  startRunningSync(42, 'inc')

  failWithNetworkLog()
  let state = syncStateOf(lib.id)
  assert.equal(state.status, 'waiting_retry')
  assert.equal(isSyncBusy(lib.id), true, '等待自动重试期间仍算本库忙碌')
  assert.equal(state.kind, 'full', '中断后的自动重试统一用全量补漏')
  assert.equal(state.retryAttempt, 1)
  assert.equal(state.retryMax, 2)
  assert.equal(state.downloaded, 42, '已下载计数保留')
  assert.match(state.message, /第 1\/2 次/)
  assert.match(state.message, /已下载 42 项/)
  const firstDelay = Date.parse(state.retryAt!) - Date.now()
  assert.ok(firstDelay > 25_000 && firstDelay <= 31_000, '第一次重试间隔约 30 秒')

  clearTimers(lib.id)
  state.status = 'running'

  failWithNetworkLog()
  state = syncStateOf(lib.id)
  assert.equal(state.status, 'waiting_retry')
  assert.equal(state.retryAttempt, 2)
  assert.match(state.message, /第 2\/2 次/)
  const secondDelay = Date.parse(state.retryAt!) - Date.now()
  assert.ok(secondDelay > 25_000 && secondDelay <= 31_000, '第二次重试间隔仍约 30 秒')

  clearTimers(lib.id)
  state.status = 'running'

  failWithNetworkLog()
  state = syncStateOf(lib.id)
  assert.equal(state.status, 'error')
  assert.equal(state.errorKind, 'network')
  assert.equal(state.retryAttempt, 0)
  assert.equal(state.retryAt, null)
  assert.equal(state.downloaded, 42)
  assert.match(state.message, /已自动重试 2 次/)
  assert.match(state.message, /请稍后点击「继续拉取」/)
})

test('等待自动重试期间取消 → cancelled 并清理 retry 字段', () => {
  startRunningSync(8, 'full')
  failWithNetworkLog()
  assert.equal(syncStateOf(lib.id).status, 'waiting_retry')

  cancelSync(lib.id)
  const state = syncStateOf(lib.id)
  assert.equal(state.status, 'cancelled')
  assert.equal(state.retryAttempt, 0)
  assert.equal(state.retryMax, 0)
  assert.equal(state.retryAt, null)
  assert.equal(state.errorKind, null)
})

test('看门狗：非运行态/无进程时不误触发', () => {
  resetSyncState(lib.id)
  assert.equal(checkSyncStall(lib.id), false)
  syncStateOf(lib.id).status = 'running'
  syncStateOf(lib.id).phase = 'downloading'
  assert.equal(checkSyncStall(lib.id), false, '没有子进程时不得判僵死')
})

/* ============ 2026-11-03：同步前置守卫（auth_status + cookie 实体） ============ */

/**
 * 在临时 meta.db 里造一条真实库记录。
 *
 * 为什么不直接用手写的 `lib` 常量：cookie 缺失时守卫会把库状态改成 expired，
 * 「改没改」必须回库读，只有真行才能验证（UPDATE 打在不存在的 id 上是静默 0 行，
 * 只断言返回值会漏掉这条副作用）。
 */
function seedLibrary(id: number, patch: Partial<LibraryRow>): LibraryRow {
  const row: LibraryRow = { ...lib, id, name: `lib-${id}`, ...patch }
  const meta = getMetaDb()
  // v5 之后库必须挂在某个人名下（owner 是 NOT NULL）：测试里统一挂到 id=1 的用户
  meta
    .prepare(`INSERT OR IGNORE INTO users (id, username, is_super, created_at) VALUES (1, 'u', 1, ?)`)
    .run(row.created_at)
  meta
    .prepare(
      `INSERT OR REPLACE INTO libraries
         (id, name, library_root, cache_dir, cookie_dir, account, auth_status, last_sync_at, created_at, until_found, recent_limit, owner_user_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      row.id,
      row.name,
      row.library_root,
      row.cache_dir,
      row.cookie_dir,
      row.account,
      row.auth_status,
      row.last_sync_at,
      row.created_at,
      row.until_found,
      row.recent_limit,
      row.owner_user_id ?? 1,
    )
  return row
}

/** 造一个「主 cookie 已落盘」的 cookie 目录 */
function cookieDirWithCookie(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-cookie-'))
  fs.writeFileSync(path.join(dir, 'user@example.com'), 'cookie')
  return dir
}

test('startSync：有 account 但 auth_status=none（提交邮箱后从未认证成功）→ 拒绝', () => {
  resetSyncState(lib.id)
  const dir = cookieDirWithCookie()
  try {
    // 这正是 bug 的现场：点过「登录」、只填了邮箱，account 已写库，但从未完成验证
    seedLibrary(991, { account: 'user@example.com', auth_status: 'none', cookie_dir: dir })
    // 变异验证：把守卫改回 `if (!lib.account)` 时，这一行会真的 spawn 进程并返回 ok:true
    const r = startSync(getLibraryById(991)!, 'full')
    assert.equal(r.ok, false, 'account 有值不等于已认证，不能放行')
    assert.match(r.message, /尚未完成 iCloud 链接/)
    assert.equal(isSyncBusy(), false, '被拒的任务不得留下 running 状态')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('startSync：auth_status=expired → 拒绝并提示重新登录', () => {
  resetSyncState(lib.id)
  const dir = cookieDirWithCookie()
  try {
    seedLibrary(992, { account: 'user@example.com', auth_status: 'expired', cookie_dir: dir })
    const r = startSync(getLibraryById(992)!, 'inc')
    assert.equal(r.ok, false)
    assert.match(r.message, /已过期/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('startSync：状态说已链接但 cookie 不在盘 → 拒绝，并把库状态修正为 expired', () => {
  resetSyncState(lib.id)
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-nocookie-'))
  try {
    seedLibrary(993, { account: 'user@example.com', auth_status: 'authed', cookie_dir: emptyDir })
    const r = startSync(getLibraryById(993)!, 'full')
    assert.equal(r.ok, false)
    assert.match(r.message, /cookie 文件缺失/)
    assert.equal(
      getLibraryById(993)!.auth_status,
      'expired',
      '状态与磁盘不符时要自愈成 expired，提示用户重登',
    )
  } finally {
    fs.rmSync(emptyDir, { recursive: true, force: true })
  }
})

test('startSync：authed 且 cookie 在盘 → 放行（守卫不得过度拦截）', async () => {
  resetSyncState(lib.id)
  const dir = cookieDirWithCookie()
  const prevExe = config.icloudpdExe
  try {
    seedLibrary(994, { account: 'user@example.com', auth_status: 'authed', cookie_dir: dir })
    // 指向不存在的可执行文件：只为证明守卫放过，进程起不来（spawn error 落 error 状态）
    config.icloudpdExe = path.join(dir, 'no-such-icloudpd.exe')
    const r = startSync(getLibraryById(994)!, 'full')
    assert.equal(r.ok, true, '正常库必须能启动，否则守卫就是过度拦截')
    // spawn 失败要经过取槽位 → error 事件 → 收尾扫描 → error 终态，不能用固定延时假定落定时刻；
    // 并发跑全量测试时 50ms 会被机器负载拖过，这里轮询到终态再断言。
    for (let i = 0; i < 1000; i++) {
      if (syncStateOf(994).status === 'error') break
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    assert.equal(syncStateOf(994).status, 'error')
  } finally {
    config.icloudpdExe = prevExe
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('startSync：同库导入持有租约时在领域层拒绝启动', () => {
  resetSyncState(995)
  const dir = cookieDirWithCookie()
  const held = acquireLibraryOperation(995, 'import')
  try {
    assert.equal(held.ok, true)
    seedLibrary(995, { account: 'user@example.com', auth_status: 'authed', cookie_dir: dir })
    const r = startSync(getLibraryById(995)!, 'full')
    assert.equal(r.ok, false, '同库导入占用租约时同步必须被拒绝')
    assert.match(r.message, /照片导入进行中/)
    assert.equal(libraryOperationHolder(995), 'import', '被拒绝的同步不得抢占或破坏导入租约')
    assert.equal(syncStateOf(995).status, 'idle', '被拒绝不得留下 running 状态')
  } finally {
    if (held.ok) held.lease.release()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('startSync：同库云端对齐持有租约时在领域层拒绝启动', () => {
  resetSyncState(997)
  const dir = cookieDirWithCookie()
  const held = acquireLibraryOperation(997, 'clouddiff')
  try {
    assert.equal(held.ok, true)
    seedLibrary(997, { account: 'user@example.com', auth_status: 'authed', cookie_dir: dir })
    const r = startSync(getLibraryById(997)!, 'full')
    assert.equal(r.ok, false, '同库云端对齐占用租约时同步必须被拒绝')
    assert.equal(r.message, '云端对齐检查执行中，请等待完成或取消后再同步')
    assert.equal(libraryOperationHolder(997), 'clouddiff', '被拒绝的同步不得抢占或破坏对齐租约')
    assert.equal(syncStateOf(997).status, 'idle', '被拒绝不得留下 running 状态')
  } finally {
    if (held.ok) held.lease.release()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('startSync：启动前残留进程清理失败 → 拒绝启动并释放租约，不叠加新进程', () => {
  resetSyncState(998)
  const dir = cookieDirWithCookie()
  const row = seedLibrary(998, {
    account: 'user@example.com',
    auth_status: 'authed',
    cookie_dir: dir,
    library_root: path.join(dir, 'libroot'),
    cache_dir: path.join(dir, 'cache'),
  })
  const icloudDir = path.join(row.library_root, 'icloud')
  const cmd =
    `"C:\\vendor\\icloudpd-job-runner.exe" --parent-pid 9999 -- ` +
    `"C:\\vendor\\icloudpd.exe" --directory "${icloudDir}" --cookie-directory "${row.cookie_dir}"`
  try {
    setSyncProcessGuardDefaultDepsForTest({
      listProcesses: () => ({
        ok: true,
        processes: [
          {
            pid: 1234,
            parentPid: 9999,
            name: 'icloudpd-job-runner.exe',
            executablePath: null,
            commandLine: cmd,
            createdAtMs: 100,
          },
        ],
      }),
      killProcessTree: () => true,
      sleep: () => {},
    })
    const r = startSync(getLibraryById(998)!, 'full')
    assert.equal(r.ok, false, '残留进程清不掉时不得启动新的同步')
    assert.match(r.message, /1234/)
    assert.equal(syncStateOf(998).status, 'idle', '被拒绝不得留下 running 状态')
    assert.equal(libraryOperationHolder(998), null, '被拒绝必须释放同库租约')
  } finally {
    setSyncProcessGuardDefaultDepsForTest(null)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('cancelSync：残留 running 清理失败保持阻断态，重试清理成功后才落 cancelled 并清登记', () => {
  resetSyncState(989)
  const dir = cookieDirWithCookie()
  const row = seedLibrary(989, {
    account: 'user@example.com',
    auth_status: 'authed',
    cookie_dir: dir,
    library_root: path.join(dir, 'libroot'),
    cache_dir: path.join(dir, 'cache'),
  })
  const icloudDir = path.join(row.library_root, 'icloud')
  const cmd =
    `"C:\\vendor\\icloudpd-job-runner.exe" --parent-pid 9999 -- ` +
    `"C:\\vendor\\icloudpd.exe" --directory "${icloudDir}" --cookie-directory "${row.cookie_dir}"`
  let processes = [
    {
      pid: 1234,
      parentPid: 9999,
      name: 'icloudpd-job-runner.exe',
      executablePath: null,
      commandLine: cmd,
      createdAtMs: 100,
    },
  ]
  let canKill = false
  try {
    upsertRunningSyncRuntime({ libraryId: 989, pid: 1234, kind: 'full' })
    setSyncProcessGuardDefaultDepsForTest({
      listProcesses: () => ({ ok: true, processes: processes.map((p) => ({ ...p })) }),
      killProcessTree: () => {
        if (canKill) processes = []
        return true
      },
      sleep: () => {},
    })
    assert.equal(hydrateInterruptedSyncForLibrary(989), true)
    assert.equal(syncStateOf(989).status, 'running')
    assert.match(syncStateOf(989).message, /1234/)
    assert.match(syncStateOf(989).message, /取消同步/)

    cancelSync(989)
    assert.equal(syncStateOf(989).status, 'running', '清不掉进程时不能落 cancelled')
    assert.match(syncStateOf(989).message, /1234/)
    assert.equal(getSyncRuntime(989)?.status, 'running')

    canKill = true
    cancelSync(989)
    assert.equal(syncStateOf(989).status, 'cancelled')
    assert.equal(getSyncRuntime(989), null)
  } finally {
    setSyncProcessGuardDefaultDepsForTest(null)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('startSync：搬运期 watcher 常驻原地切回普通监听，终态释放租约', async () => {
  resetSyncState(996)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-lease-'))
  const libRoot = path.join(dir, 'lib')
  const cacheDir = path.join(dir, 'cache')
  const cookieDir = path.join(dir, 'cookies')
  fs.mkdirSync(libRoot, { recursive: true })
  fs.mkdirSync(cacheDir, { recursive: true })
  fs.mkdirSync(cookieDir, { recursive: true })
  fs.writeFileSync(path.join(cookieDir, 'user@example.com'), 'cookie')
  const prevExe = config.icloudpdExe
  const row = seedLibrary(996, {
    account: 'user@example.com',
    auth_status: 'authed',
    cookie_dir: cookieDir,
    library_root: libRoot,
    cache_dir: cacheDir,
  })
  const paths = libraryPathsOf(row)
  try {
    config.icloudpdExe = path.join(dir, 'no-such-icloudpd.exe')
    // 先以普通监听常驻，记录当前代数：搬运期切到落位采集、收尾切回普通监听都必须原地切换，
    // 若任何一步走了旧实现 stop→start，代数会递增（这里用代数钉住「监听不关闭重建」）。
    startWatcher(paths)
    const genIdle = currentWatcherGeneration(paths)
    assert.equal(isWatcherActive(paths), true)

    const started = startSync(getLibraryById(996)!, 'full')
    assert.equal(started.ok, true)
    // startSync 在领域层同步抢占租约：返回瞬间即持有，无需等子进程真正 spawn
    assert.equal(libraryOperationHolder(996), 'sync', '同步启动瞬间应持有同库租约')

    // 领域层互斥：同步进行中，同库导入必须被拒绝
    const blocked = startLocalImport(row, path.join(dir, 'src'), 'copy')
    assert.equal(blocked.ok, false)
    assert.match(blocked.message, /同步任务执行中/)

    // spawn 失败 → 收尾扫描 → error 终态；期间 watcher 不关闭重建，终态释放租约
    for (let i = 0; i < 400; i++) {
      if (syncStateOf(996).status === 'error' && libraryOperationHolder(996) === null) break
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    assert.equal(syncStateOf(996).status, 'error')
    assert.equal(libraryOperationHolder(996), null, '终态必须释放同库租约')
    assert.equal(currentWatcherGeneration(paths), genIdle, '搬运与收尾全程不得 stop/重建监听句柄')
    assert.equal(isWatcherActive(paths), true, '收尾后监听应继续常驻')
  } finally {
    config.icloudpdExe = prevExe
    stopWatcher(paths)
    await new Promise((resolve) => setTimeout(resolve, 150))
    closeDbFor(paths.dbPath)
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})
