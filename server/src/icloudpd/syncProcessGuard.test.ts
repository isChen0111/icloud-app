/**
 * 同步子进程防孤儿保护单测：
 * - 运行登记按 PID 精确写入/清除，旧 exit 不会误清新任务；
 * - 启动恢复只杀「PID 存活 + 命令行命中 icloudpd 与本库 icloud 目录」的遗留进程；
 * - 恢复后首次激活库时把状态恢复为 error + 继续拉取文案；
 * - 库删除时同步登记随之清理。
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
  hydrateInterruptedSyncForLibrary,
  matchesSyncProcessCommandLine,
  recordSyncProcessStarted,
  recoverStaleSyncProcessesOnStartup,
  resetSyncProcessGuardForTest,
} = await import('./syncProcessGuard.js')
const { resetSyncState, syncStateOf } = await import('./state.js')

const meta = getMetaDb()
meta.prepare(`INSERT OR IGNORE INTO users (id, username, is_super, created_at) VALUES (1, 'u', 1, 'x')`).run()

function ensureLibraryRow(): void {
  meta
    .prepare(
      `INSERT OR IGNORE INTO libraries
         (id, name, library_root, cache_dir, cookie_dir, account, auth_status, created_at, owner_user_id)
       VALUES (1, '测试库', '/tmp/photo-lib1', '/tmp/cache-lib1', '/tmp/cookie-lib1',
               'me@example.com', 'authed', '2026-12-29T00:00:00.000Z', 1)`,
    )
    .run()
}

beforeEach(() => {
  ensureLibraryRow()
})

afterEach(() => {
  meta.exec(`DELETE FROM sync_runtime`)
  resetSyncState(1)
  resetSyncProcessGuardForTest()
})

test('matchesSyncProcessCommandLine：只认 icloudpd 且命中本库 icloud 目录', () => {
  const cmd =
    '"C:\\tools\\icloudpd-1.37.0-windows-amd64.exe" --username 8613383818925 ' +
    '--directory "F:\\PhotoLib\\lib3\\icloud" --domain cn'
  assert.equal(matchesSyncProcessCommandLine(cmd, 'F:\\PhotoLib\\lib3\\icloud'), true)
  assert.equal(matchesSyncProcessCommandLine(cmd, 'F:/PhotoLib/lib3/icloud'), true)
  assert.equal(matchesSyncProcessCommandLine(cmd, 'F:\\PhotoLib\\lib2\\icloud'), false)
  assert.equal(
    matchesSyncProcessCommandLine('notepad.exe F:\\PhotoLib\\lib3\\icloud', 'F:\\PhotoLib\\lib3\\icloud'),
    false,
  )
  assert.equal(matchesSyncProcessCommandLine(null, 'F:\\PhotoLib\\lib3\\icloud'), false)
})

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

  // 再次清理无副作用
  clearSyncProcessRecord(1, 5555)
})

test('启动恢复：命中本库的遗留 icloudpd 被终止并标 interrupted，激活时恢复继续拉取状态', () => {
  upsertRunningSyncRuntime({
    libraryId: 1,
    pid: 4242,
    kind: 'full',
    startedAt: '2026-12-29T11:56:47.000Z',
  })
  const killed: number[] = []
  let probedPid = -1
  const expectedDir = libraryIcloudDir(getLibraryById(1)!.library_root)
  const result = recoverStaleSyncProcessesOnStartup({
    inspectProcess: (pid) => {
      probedPid = pid
      return {
        alive: true,
        commandLine: `F:\\data\\icloudpd-1.37.0-windows-amd64.exe --directory "${expectedDir}" --domain cn`,
      }
    },
    killProcessTree: (pid) => killed.push(pid),
  })

  assert.equal(probedPid, 4242)
  assert.deepEqual(killed, [4242])
  assert.deepEqual(result.killedPids, [4242])
  assert.deepEqual(result.interruptedLibraryIds, [1])

  const row = getSyncRuntime(1)!
  assert.equal(row.status, 'interrupted')
  assert.equal(row.pid, null)
  assert.equal(row.kind, 'full')

  assert.equal(hydrateInterruptedSyncForLibrary(1), true)
  const state = syncStateOf(1)
  assert.equal(state.status, 'error')
  assert.equal(state.phase, 'idle')
  assert.equal(state.watcherCollecting, false)
  assert.equal(state.errorKind, 'unknown')
  assert.equal(state.message, SYNC_INTERRUPTED_MESSAGE)
  assert.equal(state.kind, 'full')
  assert.equal(state.startedAt, '2026-12-29T11:56:47.000Z')
  assert.ok(state.finishedAt, '应记录中断时间')
  assert.match(state.message, /继续拉取/)

  // 已有恢复状态后重复激活不应覆盖
  assert.equal(hydrateInterruptedSyncForLibrary(1), false)
})

test('启动恢复：PID 被无关进程复用时不终止，只标 interrupted', () => {
  upsertRunningSyncRuntime({ libraryId: 1, pid: 7777, kind: 'inc' })
  const killed: number[] = []
  const result = recoverStaleSyncProcessesOnStartup({
    inspectProcess: () => ({ alive: true, commandLine: 'notepad.exe C:\\notes.txt' }),
    killProcessTree: (pid) => killed.push(pid),
  })
  assert.deepEqual(killed, [])
  assert.deepEqual(result.killedPids, [])
  assert.equal(getSyncRuntime(1)?.status, 'interrupted')
})

test('启动恢复：同机另一照片库的 icloudpd 也不误杀', () => {
  upsertRunningSyncRuntime({ libraryId: 1, pid: 8888, kind: 'full' })
  const killed: number[] = []
  recoverStaleSyncProcessesOnStartup({
    inspectProcess: () => ({
      alive: true,
      commandLine: 'icloudpd.exe --directory "C:\\Other\\lib2\\icloud"',
    }),
    killProcessTree: (pid) => killed.push(pid),
  })
  assert.deepEqual(killed, [])
  assert.equal(getSyncRuntime(1)?.status, 'interrupted')
})

test('启动恢复：遗留进程已退出时不调用终止，仍标 interrupted 供界面提示', () => {
  upsertRunningSyncRuntime({ libraryId: 1, pid: 9999, kind: 'full' })
  const killed: number[] = []
  const result = recoverStaleSyncProcessesOnStartup({
    inspectProcess: () => ({ alive: false, commandLine: null }),
    killProcessTree: (pid) => killed.push(pid),
  })
  assert.deepEqual(killed, [])
  assert.deepEqual(result.interruptedLibraryIds, [1])
  assert.equal(getSyncRuntime(1)?.status, 'interrupted')
})

test('clearSyncRuntimeIfPidMatches：按库与 PID 精确清理', () => {
  upsertRunningSyncRuntime({ libraryId: 1, pid: 1111, kind: 'full' })
  clearSyncRuntimeIfPidMatches(1, 2222)
  assert.equal(getSyncRuntime(1)?.pid, 1111)
  clearSyncRuntimeIfPidMatches(1, 1111)
  assert.equal(getSyncRuntime(1), null)
})
