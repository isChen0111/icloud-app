/**
 * 同步子进程防孤儿保护（应用层进程表对账）单测：
 * - 命令行精确解析（引号/空格/中文/正反斜杠，lib1 不误配 lib10）；
 * - 事实源是进程表：无 DB 记录 / PID 被覆盖 / 启动清扫都能发现并清理孤儿；
 * - 只杀孤儿或本实例残留，不误杀另一活跃后端实例与 PID 复用的无关进程；
 * - 杀后复查失败保留 running + 残留 PID，不假装 interrupted；
 * - 启动前 / 取消残留态 / 删库前清理失败必须阻断（由 sync / deleteFlow 用例与这里共同覆盖）。
 */
import { afterEach, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'

// 隔离 meta.db：必须在 guard / db 模块之前改 config.metaDbPath
const { config } = await import('../config.js')
config.metaDbPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'icloud-sync-guard-test-')), 'meta.db')

const { getMetaDb, getLibraryById, libraryIcloudDir } = await import('../db/libraries.js')
const { clearSyncRuntimeIfPidMatches, getSyncRuntime, upsertRunningSyncRuntime } =
  await import('../db/syncRuntime.js')
const {
  SYNC_INTERRUPTED_MESSAGE,
  clearSyncProcessRecord,
  cleanupResidualProcessesForLibrary,
  hydrateInterruptedSyncForLibrary,
  matchesSyncProcessCommandLine,
  recordSyncProcessStarted,
  recoverStaleSyncProcessesOnStartup,
  resetSyncProcessGuardForTest,
  terminateProcessSubtree,
  tokenizeWindowsCommandLine,
} = await import('./syncProcessGuard.js')
const { resetSyncState, syncStateOf } = await import('./state.js')

type ProcessInfo = import('../core/processTree.js').ProcessInfo
type ProcessCleanupDeps = import('./syncProcessGuard.js').ProcessCleanupDeps

const meta = getMetaDb()
meta.prepare(`INSERT OR IGNORE INTO users (id, username, is_super, created_at) VALUES (1, 'u', 1, 'x')`).run()

function seedLibrary(
  id: number,
  patch: Partial<{ library_root: string; cache_dir: string; cookie_dir: string }> = {},
): void {
  const root = patch.library_root ?? `F:\\PhotoLib\\lib${id}`
  const cache = patch.cache_dir ?? `F:\\data\\cache\\lib${id}`
  const cookie = patch.cookie_dir ?? `${cache}\\cookies`
  meta
    .prepare(
      `INSERT OR REPLACE INTO libraries
         (id, name, library_root, cache_dir, cookie_dir, account, auth_status, created_at, owner_user_id)
       VALUES (?, ?, ?, ?, ?, 'me@example.com', 'authed', '2026-12-29T00:00:00.000Z', 1)`,
    )
    .run(id, `测试库${id}`, root, cache, cookie)
}

function cmdFor(
  libId: number,
  opts: { untilFound?: boolean; exe?: string; parentPid?: number; runner?: boolean } = {},
): string {
  const lib = getLibraryById(libId)!
  const icloudDir = libraryIcloudDir(lib.library_root)
  const exe = opts.exe ?? 'C:\\vendor\\icloudpd-1.37.0-windows-amd64.exe'
  const inner = [
    `"${exe}"`,
    '--username',
    'me@example.com',
    '--directory',
    `"${icloudDir}"`,
    '--domain',
    'cn',
    '--cookie-directory',
    `"${lib.cookie_dir}"`,
    ...(opts.untilFound ? ['--until-found', '20'] : []),
  ].join(' ')
  if (opts.runner) {
    return `"C:\\vendor\\icloudpd-job-runner.exe" --parent-pid ${opts.parentPid ?? 999} -- ${inner}`
  }
  return inner
}

function proc(
  pid: number,
  parentPid: number | null,
  commandLine: string,
  opts: { name?: string; createdAtMs?: number | null } = {},
): ProcessInfo {
  const isRunner = commandLine.includes('icloudpd-job-runner')
  return {
    pid,
    parentPid,
    name: opts.name ?? (isRunner ? 'icloudpd-job-runner.exe' : 'icloudpd-1.37.0-windows-amd64.exe'),
    executablePath: null,
    commandLine,
    createdAtMs: opts.createdAtMs === undefined ? pid * 100 : opts.createdAtMs,
  }
}

interface ProcessWorldOpts {
  killNoop?: boolean
  failListFromCall?: number
  failListAlways?: boolean
}

/** 可注入的模拟进程表：killProcessTree 按 /T 语义移除目标及其所有后代 */
function createProcessWorld(initial: ProcessInfo[], opts: ProcessWorldOpts = {}) {
  let processes = initial.map((p) => ({ ...p }))
  const killed: number[] = []
  let listCalls = 0
  const deps: ProcessCleanupDeps = {
    listProcesses: () => {
      listCalls += 1
      if (
        opts.failListAlways ||
        (opts.failListFromCall !== undefined && listCalls >= opts.failListFromCall)
      ) {
        return { ok: false, processes: [], error: '模拟进程表读取失败' }
      }
      return { ok: true, processes: processes.map((p) => ({ ...p })) }
    },
    killProcessTree: (pid) => {
      killed.push(pid)
      if (opts.killNoop) return true
      const remove = new Set([pid])
      let changed = true
      while (changed) {
        changed = false
        for (const p of processes) {
          if (p.parentPid != null && remove.has(p.parentPid) && !remove.has(p.pid)) {
            remove.add(p.pid)
            changed = true
          }
        }
      }
      processes = processes.filter((p) => !remove.has(p.pid))
      return true
    },
    sleep: () => {},
  }
  return {
    deps,
    killed,
    getProcesses: () => processes,
    getListCalls: () => listCalls,
  }
}

beforeEach(() => {
  seedLibrary(1)
})

afterEach(() => {
  meta.exec(`DELETE FROM sync_runtime`)
  meta.exec(`DELETE FROM libraries`)
  for (const id of [1, 2, 3, 10, 999]) resetSyncState(id)
  resetSyncProcessGuardForTest()
})

/* ============================== 命令行解析 ============================== */

test('matchesSyncProcessCommandLine：精确匹配目录路径，处理引号/空格/中文/正反斜杠且不做子串匹配', () => {
  assert.deepEqual(tokenizeWindowsCommandLine('a "b c" d\\"e f\\\\g'), ['a', 'b c', 'd"e', 'f\\\\g'])

  const dir = 'F:\\PhotoLib\\相册 三\\icloud'
  const cmd =
    '"C:\\tools\\icloudpd-1.37.0-windows-amd64.exe" --username 8613383818925 ' +
    `--directory "${dir}" --domain cn`
  assert.equal(matchesSyncProcessCommandLine(cmd, dir), true)
  assert.equal(matchesSyncProcessCommandLine(cmd, 'F:/PhotoLib/相册 三/icloud/'), true)
  assert.equal(matchesSyncProcessCommandLine(cmd, 'F:\\PhotoLib\\相册 三\\icloud2'), false)
  assert.equal(matchesSyncProcessCommandLine(cmd, 'F:\\PhotoLib\\lib2\\icloud'), false)

  // runner 包装命令行同样能解析出 --directory
  const runner =
    '"C:\\vendor\\icloudpd-job-runner.exe" --parent-pid 123 -- ' +
    `"C:\\vendor\\icloudpd.exe" --directory "${dir}" --cookie-directory "F:\\data\\cookies"`
  assert.equal(matchesSyncProcessCommandLine(runner, dir), true)

  // lib1 不得误匹配 lib10
  const lib10 = 'F:\\PhotoLib\\lib10\\icloud'
  assert.equal(matchesSyncProcessCommandLine(cmd, lib10), false)
  assert.equal(
    matchesSyncProcessCommandLine(`icloudpd.exe --directory "${lib10}"`, 'F:\\PhotoLib\\lib1\\icloud'),
    false,
  )

  assert.equal(
    matchesSyncProcessCommandLine('notepad.exe F:\\PhotoLib\\lib1\\icloud', 'F:\\PhotoLib\\lib1\\icloud'),
    false,
  )
  assert.equal(matchesSyncProcessCommandLine(null, 'F:\\PhotoLib\\lib1\\icloud'), false)
})

/* ============================== 运行登记 ============================== */

test('运行登记：写入 running，旧 PID 的迟到清理不误删新记录，匹配 PID 才清除', () => {
  const lib = getLibraryById(1)!
  syncStateOf(1).startedAt = '2026-12-29T12:00:00.000Z'
  recordSyncProcessStarted(lib, 5555, 'inc')

  const row = getSyncRuntime(1)!
  assert.equal(row.status, 'running')
  assert.equal(row.pid, 5555)
  assert.equal(row.kind, 'inc')
  assert.equal(row.startedAt, '2026-12-29T12:00:00.000Z')

  clearSyncProcessRecord(1, 4444)
  assert.equal(getSyncRuntime(1)?.pid, 5555, '旧 PID 的清理不能删掉当前任务记录')

  clearSyncProcessRecord(1, 5555)
  assert.equal(getSyncRuntime(1), null)
  clearSyncProcessRecord(1, 5555)
})

/* ============================== 启动清扫 ============================== */

test('启动清扫：无 DB 记录也能靠进程表发现孤儿 runner 树并清理，补记 interrupted 供继续拉取', () => {
  const world = createProcessWorld([
    proc(1000, 9999, cmdFor(1, { runner: true, parentPid: 9999 }), { createdAtMs: 1000 }),
    proc(1001, 1000, cmdFor(1), { createdAtMs: 2000 }),
  ])
  const result = recoverStaleSyncProcessesOnStartup(world.deps)

  assert.equal(result.ok, true)
  assert.deepEqual(result.killedPids, [1000], '只杀根 runner，taskkill /T 带整棵树')
  assert.deepEqual(world.killed, [1000])
  assert.deepEqual(result.interruptedLibraryIds, [1])
  assert.equal(world.getProcesses().length, 0)

  const row = getSyncRuntime(1)!
  assert.equal(row.status, 'interrupted')
  assert.equal(row.pid, null)
  assert.equal(row.kind, 'full')
  assert.equal(hydrateInterruptedSyncForLibrary(1), true)
  const state = syncStateOf(1)
  assert.equal(state.status, 'error')
  assert.equal(state.phase, 'idle')
  assert.equal(state.errorKind, 'unknown')
  assert.equal(state.message, SYNC_INTERRUPTED_MESSAGE)
  assert.match(state.message, /继续拉取/)
  assert.equal(hydrateInterruptedSyncForLibrary(1), false, '已有恢复状态后重复激活不覆盖')
})

test('启动清扫：DB 里的 PID 被覆盖/过期，仍按进程表发现并清理真正的孤儿', () => {
  upsertRunningSyncRuntime({ libraryId: 1, pid: 4242, kind: 'inc', startedAt: '2026-12-29T11:00:00.000Z' })
  const world = createProcessWorld([
    proc(1000, 9999, cmdFor(1, { runner: true, untilFound: true }), { createdAtMs: 1000 }),
    proc(1001, 1000, cmdFor(1, { untilFound: true }), { createdAtMs: 2000 }),
  ])
  const result = recoverStaleSyncProcessesOnStartup(world.deps)
  assert.equal(result.ok, true)
  assert.deepEqual(result.killedPids, [1000])
  assert.deepEqual(result.interruptedLibraryIds, [1])
  const row = getSyncRuntime(1)!
  assert.equal(row.status, 'interrupted')
  assert.equal(row.kind, 'inc', '保留 running 记录里的 kind')
})

test('启动清扫：同库两个孤儿全部清理', () => {
  const world = createProcessWorld([
    proc(1000, 9999, cmdFor(1, { runner: true }), { createdAtMs: 1000 }),
    proc(1001, 1000, cmdFor(1), { createdAtMs: 2000 }),
    proc(2000, 8888, cmdFor(1, { runner: true }), { createdAtMs: 3000 }),
    proc(2001, 2000, cmdFor(1), { createdAtMs: 4000 }),
  ])
  const result = recoverStaleSyncProcessesOnStartup(world.deps)
  assert.equal(result.ok, true)
  assert.deepEqual(result.killedPids, [1000, 2000])
  assert.deepEqual(result.interruptedLibraryIds, [1])
  assert.equal(world.getProcesses().length, 0)
})

test('启动清扫：无 DB 记录但只有认证/云对齐孤儿（无 --directory）也能清理，不伪造同步中断记录', () => {
  const lib = getLibraryById(1)!
  const authCmd = `"C:\\vendor\\icloudpd.exe" --username me@example.com --cookie-directory "${lib.cookie_dir}" --auth-only`
  const world = createProcessWorld([proc(1000, 9999, authCmd, { createdAtMs: 1000 })])
  const result = recoverStaleSyncProcessesOnStartup(world.deps)
  assert.equal(result.ok, true)
  assert.deepEqual(result.killedPids, [1000])
  assert.deepEqual(result.interruptedLibraryIds, [])
  assert.equal(getSyncRuntime(1), null)
})

test('启动清扫：进程表读取失败时不清记录、不标 interrupted，保留 running 原始 PID', () => {
  upsertRunningSyncRuntime({ libraryId: 1, pid: 4242, kind: 'full' })
  const world = createProcessWorld([], { failListAlways: true })
  const result = recoverStaleSyncProcessesOnStartup(world.deps)
  assert.equal(result.ok, false)
  assert.equal(result.errors.length, 1)
  assert.deepEqual(result.interruptedLibraryIds, [])
  const row = getSyncRuntime(1)!
  assert.equal(row.status, 'running')
  assert.equal(row.pid, 4242)
})

test('启动清扫：终止命令无效/进程仍存活 → 保留 running + 残留 PID，不标 interrupted，并记录错误', () => {
  upsertRunningSyncRuntime({ libraryId: 1, pid: 1000, kind: 'inc', startedAt: '2026-12-29T10:00:00.000Z' })
  const world = createProcessWorld(
    [proc(1000, 9999, cmdFor(1, { runner: true, untilFound: true }), { createdAtMs: 1000 })],
    { killNoop: true },
  )
  const result = recoverStaleSyncProcessesOnStartup(world.deps)
  assert.equal(result.ok, false)
  assert.deepEqual(result.interruptedLibraryIds, [])
  assert.deepEqual(result.remainingPids, [1000])
  assert.ok(result.errors[0]?.includes('1000'))
  const row = getSyncRuntime(1)!
  assert.equal(row.status, 'running')
  assert.equal(row.pid, 1000)
  assert.equal(row.kind, 'inc')
  assert.equal(row.startedAt, '2026-12-29T10:00:00.000Z')
})

test('启动清扫：杀后无法重新读取进程表（不能确认退出）→ 也不标 interrupted，保留 running 残留 PID', () => {
  const world = createProcessWorld([proc(1000, 9999, cmdFor(1, { runner: true }), { createdAtMs: 1000 })], {
    failListFromCall: 2,
  })
  const result = recoverStaleSyncProcessesOnStartup(world.deps)
  assert.equal(result.ok, false)
  assert.deepEqual(result.interruptedLibraryIds, [])
  assert.deepEqual(result.remainingPids, [1000])
  const row = getSyncRuntime(1)!
  assert.equal(row.status, 'running')
  assert.equal(row.pid, 1000)
})

test('启动清扫：杀进程需要重试时，复查轮次内确认退出即成功', () => {
  upsertRunningSyncRuntime({ libraryId: 1, pid: 1000, kind: 'full' })
  let attempts = 0
  let alive = [proc(1000, 9999, cmdFor(1, { runner: true }), { createdAtMs: 1000 })]
  const deps: ProcessCleanupDeps = {
    listProcesses: () => ({ ok: true, processes: alive.map((p) => ({ ...p })) }),
    killProcessTree: () => {
      attempts += 1
      if (attempts >= 2) alive = []
      return true
    },
    sleep: () => {},
  }
  const result = recoverStaleSyncProcessesOnStartup(deps)
  assert.equal(result.ok, true)
  assert.equal(attempts, 2)
  assert.deepEqual(result.killedPids, [1000])
  assert.equal(getSyncRuntime(1)?.status, 'interrupted')
})

test('启动清扫：父 PID 已被无关新进程复用（父比子新）仍判定为孤儿并清理', () => {
  const world = createProcessWorld([
    proc(500, 1, 'notepad.exe C:\\notes.txt', { name: 'notepad.exe', createdAtMs: 5000 }),
    proc(1000, 500, cmdFor(1, { runner: true }), { createdAtMs: 1000 }),
  ])
  const result = recoverStaleSyncProcessesOnStartup(world.deps)
  assert.equal(result.ok, true)
  assert.deepEqual(result.killedPids, [1000])
  assert.deepEqual(result.interruptedLibraryIds, [1])
  assert.equal(
    world.getProcesses().some((p) => p.pid === 500),
    true,
    '无关父进程不能被误杀',
  )
})

test('启动清扫：另一活跃后端实例正在跑的本库进程不误杀、不改写其 running 登记', () => {
  upsertRunningSyncRuntime({ libraryId: 1, pid: 2000, kind: 'full' })
  const world = createProcessWorld([
    proc(999, 1, 'node.exe server.js', { name: 'node.exe', createdAtMs: 500 }),
    proc(2000, 999, cmdFor(1, { runner: true, parentPid: 999 }), { createdAtMs: 1000 }),
    proc(2001, 2000, cmdFor(1), { createdAtMs: 2000 }),
  ])
  const result = recoverStaleSyncProcessesOnStartup(world.deps)
  assert.equal(result.ok, true)
  assert.deepEqual(result.killedPids, [])
  assert.deepEqual(world.killed, [])
  assert.deepEqual(result.interruptedLibraryIds, [])
  assert.deepEqual(result.blockedLibraryIds, [1])
  const row = getSyncRuntime(1)!
  assert.equal(row.status, 'running')
  assert.equal(row.pid, 2000)
  assert.equal(world.getProcesses().length, 3)
})

test('启动清扫：PID 被无关进程复用（非 icloudpd）时不终止，只把原 running 记录标 interrupted', () => {
  upsertRunningSyncRuntime({ libraryId: 1, pid: 7777, kind: 'inc' })
  const world = createProcessWorld([
    proc(7777, 1, 'notepad.exe C:\\notes.txt', { name: 'notepad.exe', createdAtMs: 1000 }),
  ])
  const result = recoverStaleSyncProcessesOnStartup(world.deps)
  assert.equal(result.ok, true)
  assert.deepEqual(result.killedPids, [])
  assert.deepEqual(world.killed, [])
  assert.deepEqual(result.interruptedLibraryIds, [1])
  assert.equal(getSyncRuntime(1)?.status, 'interrupted')
})

/* ============================== 库级清理 / 不误伤 ============================== */

test('库级清理：按精确路径匹配，lib1 的清理不会动 lib10 的孤儿进程', () => {
  seedLibrary(10)
  const world = createProcessWorld([
    proc(1000, 9999, cmdFor(10, { runner: true }), { createdAtMs: 1000 }),
    proc(1001, 1000, cmdFor(10), { createdAtMs: 2000 }),
  ])
  const lib1 = getLibraryById(1)!
  const r1 = cleanupResidualProcessesForLibrary(lib1, world.deps)
  assert.equal(r1.ok, true)
  assert.deepEqual(r1.killedPids, [])
  assert.equal(world.getProcesses().length, 2, 'lib10 的进程不得被 lib1 误杀')

  const lib10 = getLibraryById(10)!
  const r10 = cleanupResidualProcessesForLibrary(lib10, world.deps)
  assert.equal(r10.ok, true)
  assert.deepEqual(r10.killedPids, [1000])
  assert.equal(world.getProcesses().length, 0)
})

test('库级清理：带空格/中文/引号路径的进程能匹配并清理', () => {
  seedLibrary(3, {
    library_root: 'F:\\PhotoLib\\相册 三',
    cache_dir: 'F:\\data\\cache\\lib3',
    cookie_dir: 'F:\\data\\cache\\lib3\\cookies',
  })
  const lib = getLibraryById(3)!
  const world = createProcessWorld([
    proc(1000, 9999, cmdFor(3, { runner: true }), { createdAtMs: 1000 }),
    proc(1001, 1000, cmdFor(3), { createdAtMs: 2000 }),
  ])
  const r = cleanupResidualProcessesForLibrary(lib, world.deps)
  assert.equal(r.ok, true)
  assert.deepEqual(r.killedPids, [1000])
  assert.equal(world.getProcesses().length, 0)
})

test('库级清理：存在另一活跃实例的同库进程 → 不终止并返回 blockedByOtherInstance', () => {
  const world = createProcessWorld([
    proc(999, 1, 'node.exe server.js', { name: 'node.exe', createdAtMs: 500 }),
    proc(2000, 999, cmdFor(1, { runner: true, parentPid: 999 }), { createdAtMs: 1000 }),
    proc(2001, 2000, cmdFor(1), { createdAtMs: 2000 }),
  ])
  const r = cleanupResidualProcessesForLibrary(getLibraryById(1)!, world.deps)
  assert.equal(r.ok, false)
  assert.equal(r.blockedByOtherInstance, true)
  assert.deepEqual(r.killedPids, [])
  assert.deepEqual(r.remainingPids, [2000])
  assert.deepEqual(world.killed, [])
  assert.equal(world.getProcesses().length, 3)
})

test('库级清理：挂在当前进程下的残留 runner 会被终止并复查确认', () => {
  const world = createProcessWorld([
    proc(3000, process.pid, cmdFor(1, { runner: true, parentPid: process.pid }), { createdAtMs: 1000 }),
    proc(3001, 3000, cmdFor(1), { createdAtMs: 2000 }),
  ])
  const r = cleanupResidualProcessesForLibrary(getLibraryById(1)!, world.deps)
  assert.equal(r.ok, true)
  assert.deepEqual(r.killedPids, [3000])
  assert.equal(world.getProcesses().length, 0)
})

test('库级清理：杀后仍存活 → ok:false 且带 remainingPids；进程表读取失败也不当作干净', () => {
  const world = createProcessWorld([proc(1000, 9999, cmdFor(1, { runner: true }), { createdAtMs: 1000 })], {
    killNoop: true,
  })
  const r = cleanupResidualProcessesForLibrary(getLibraryById(1)!, world.deps)
  assert.equal(r.ok, false)
  assert.deepEqual(r.remainingPids, [1000])
  assert.match(r.message, /1000/)

  const fail = cleanupResidualProcessesForLibrary(getLibraryById(1)!, {
    listProcesses: () => ({ ok: false, processes: [], error: 'CIM 不可用' }),
    killProcessTree: () => true,
    sleep: () => {},
  })
  assert.equal(fail.ok, false)
  assert.match(fail.message, /无法读取系统进程列表/)
})

/* ============================== 运行时子进程终止 ============================== */

test('terminateProcessSubtree：只终止目标 runner 树，不碰同库另一活跃实例的进程', () => {
  const world = createProcessWorld([
    proc(999, 1, 'node.exe server.js', { name: 'node.exe', createdAtMs: 500 }),
    proc(3000, 9999, cmdFor(1, { runner: true }), { createdAtMs: 1000 }),
    proc(3001, 3000, cmdFor(1), { createdAtMs: 2000 }),
    proc(4000, 999, cmdFor(1, { runner: true, parentPid: 999 }), { createdAtMs: 3000 }),
    proc(4001, 4000, cmdFor(1), { createdAtMs: 4000 }),
  ])
  const r = terminateProcessSubtree(3000, { library: getLibraryById(1)!, deps: world.deps })
  assert.equal(r.ok, true)
  assert.equal(world.killed[0], 3000, '先终止 runner 根进程')
  assert.ok(!world.killed.includes(4000) && !world.killed.includes(4001), '不得碰同库另一活跃实例')
  assert.deepEqual(
    world.getProcesses().map((p) => p.pid),
    [999, 4000, 4001],
    '同库另一活跃实例的进程不能被顺手杀掉',
  )
})

test('terminateProcessSubtree：PID 已被无关进程复用 → 视为原进程已退出，不误杀', () => {
  const world = createProcessWorld([
    proc(3000, 1, 'notepad.exe C:\\notes.txt', { name: 'notepad.exe', createdAtMs: 1000 }),
  ])
  const r = terminateProcessSubtree(3000, { library: getLibraryById(1)!, deps: world.deps })
  assert.equal(r.ok, true)
  assert.deepEqual(world.killed, [])
  assert.equal(world.getProcesses().length, 1)
})

test('terminateProcessSubtree：杀不掉时返回 ok:false 与剩余 PID，不谎报成功', () => {
  const world = createProcessWorld(
    [
      proc(3000, 9999, cmdFor(1, { runner: true }), { createdAtMs: 1000 }),
      proc(3001, 3000, cmdFor(1), { createdAtMs: 2000 }),
    ],
    { killNoop: true },
  )
  const r = terminateProcessSubtree(3000, { library: getLibraryById(1)!, deps: world.deps })
  assert.equal(r.ok, false)
  assert.deepEqual(new Set(r.remainingPids), new Set([3000, 3001]))
  assert.match(r.message, /3000/)
})

/* ============================== 残留 running 记录恢复 ============================== */

test('hydrate：残留 running 记录清不掉 → 恢复为运行中阻断态（含 PID 与取消提示），不显示已停止/可继续拉取', () => {
  upsertRunningSyncRuntime({ libraryId: 1, pid: 1000, kind: 'full', startedAt: '2026-12-29T09:00:00.000Z' })
  const world = createProcessWorld([proc(1000, 9999, cmdFor(1, { runner: true }), { createdAtMs: 1000 })], {
    killNoop: true,
  })
  assert.equal(hydrateInterruptedSyncForLibrary(1, world.deps), true)
  const state = syncStateOf(1)
  assert.equal(state.status, 'running')
  assert.equal(state.phase, 'downloading')
  assert.equal(state.pid, 1000)
  assert.match(state.message, /1000/)
  assert.match(state.message, /取消同步/)
  assert.doesNotMatch(state.message, /后台下载已停止/)
})

test('hydrate：残留 running 记录这次能清干净 → 转 interrupted 并显示继续拉取', () => {
  upsertRunningSyncRuntime({ libraryId: 1, pid: 1000, kind: 'inc', startedAt: '2026-12-29T09:00:00.000Z' })
  const world = createProcessWorld([proc(1000, 9999, cmdFor(1, { runner: true }), { createdAtMs: 1000 })])
  assert.equal(hydrateInterruptedSyncForLibrary(1, world.deps), true)
  const state = syncStateOf(1)
  assert.equal(state.status, 'error')
  assert.equal(state.message, SYNC_INTERRUPTED_MESSAGE)
  assert.equal(state.kind, 'inc')
  assert.equal(getSyncRuntime(1)?.status, 'interrupted')
})

/* ============================== 数据库按 PID 清理 ============================== */

test('clearSyncRuntimeIfPidMatches：按库与 PID 精确清理', () => {
  upsertRunningSyncRuntime({ libraryId: 1, pid: 1111, kind: 'full' })
  clearSyncRuntimeIfPidMatches(1, 2222)
  assert.equal(getSyncRuntime(1)?.pid, 1111)
  clearSyncRuntimeIfPidMatches(1, 1111)
  assert.equal(getSyncRuntime(1), null)
})
