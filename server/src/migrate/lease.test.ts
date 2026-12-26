/**
 * 视频迁移：每库操作租约 + watcher 常驻维护模式集成测试
 *
 * 钉住三条不变量：
 *   ① 预检（占用该库 iCloud 会话）与执行都在领域层原子抢占同库操作租约，
 *      冲突时 409 且不得破坏既有租约；
 *   ② 任务终态（含异步任务异常/正常完成）必须释放租约；
 *   ③ 搬迁期间 watcher 保持常驻（不 stop/start、代数不变），自身 move 不触发扫描。
 */
import { afterEach } from 'node:test'
import { testInLibrary as test, overridePathsForTest } from '../test-utils/libraryScope.js'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import type { LibraryRow } from '../db/libraries.js'

// 隔离 meta.db：必须在动态 import 业务模块之前改配置
const { config } = await import('../config.js')
const metaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-lease-meta-'))
config.metaDbPath = path.join(metaDir, 'meta.db')

const { getMetaDb, getLibraryById } = await import('../db/libraries.js')
const { libraryPathsOf } = await import('../core/libraryRuntime.js')
const { acquireLibraryOperation, libraryOperationHolder, resetLibraryOperationLeasesForTest } =
  await import('../core/libraryOperationLease.js')
const { getDb, closeDbFor } = await import('../db/index.js')
const { clearPrecheck, precheckWithState, startApply } = await import('./index.js')
const { verdictStore } = await import('./verdicts.js')
const { migrateState, resetMigrateState } = await import('./state.js')
const {
  currentWatcherGeneration,
  hasWatcherDeferredDirty,
  isWatcherActive,
  isWatcherMaintenance,
  startWatcher,
  stopAllWatchers,
} = await import('../scanner/watcher.js')

afterEach(() => {
  stopAllWatchers()
  resetLibraryOperationLeasesForTest()
})

const BASE_ROW: LibraryRow = {
  id: 1,
  name: 'migrate-lease',
  library_root: '',
  cache_dir: '',
  cookie_dir: '',
  account: 'user@example.com',
  auth_status: 'authed',
  last_sync_at: null,
  created_at: new Date().toISOString(),
  until_found: 20,
  recent_limit: 0,
  detail_cache_days: 90,
  owner_user_id: 1,
}

function seedLibrary(id: number, patch: Partial<LibraryRow>): void {
  const row: LibraryRow = { ...BASE_ROW, id, name: `lib-${id}`, ...patch }
  const meta = getMetaDb()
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
}

function makeLibrary(id: number): { dir: string; dbPath: string; row: LibraryRow } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `migrate-lease-${id}-`))
  const root = path.join(dir, 'lib')
  const cache = path.join(dir, 'cache')
  const cookie = path.join(dir, 'cookies')
  fs.mkdirSync(root, { recursive: true })
  fs.mkdirSync(cache, { recursive: true })
  fs.mkdirSync(cookie, { recursive: true })
  fs.writeFileSync(path.join(cookie, 'user@example.com'), 'cookie')
  seedLibrary(id, {
    library_root: root,
    cache_dir: cache,
    cookie_dir: cookie,
    account: 'user@example.com',
    auth_status: 'authed',
  })
  const row = getLibraryById(id)!
  overridePathsForTest(libraryPathsOf(row))
  return { dir, dbPath: path.join(cache, 'library.db'), row }
}

function cleanup(dir: string, dbPath: string): void {
  stopAllWatchers()
  closeDbFor(dbPath)
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}

test('precheckWithState：同库租约冲突 409，正常结束释放租约', async (t) => {
  const id = 801
  const { dir, dbPath } = makeLibrary(id)
  t.after(() => cleanup(dir, dbPath))
  resetMigrateState()

  const held = acquireLibraryOperation(id, 'sync')
  assert.equal(held.ok, true)
  try {
    const blocked = await precheckWithState([1])
    assert.equal(blocked.ok, false)
    assert.equal(blocked.status, 409)
    assert.match(blocked.error ?? '', /同步任务执行中.*再迁移/)
    assert.equal(libraryOperationHolder(id), 'sync', '被拒的预检不得破坏既有租约')
    assert.equal(migrateState.status, 'idle', '被拒的预检不得留下 running 状态')
  } finally {
    if (held.ok) held.lease.release()
  }

  // 空批次预检不需要云端进程，用于验证租约正常获取与释放
  clearPrecheck()
  const ok = await precheckWithState([])
  assert.equal(ok.ok, true)
  assert.equal(libraryOperationHolder(id), null, '预检结束（finally）必须释放租约')
})

test('startApply：租约冲突 409；补搬任务常驻守护监听，终态释放租约且不改 watcher 代数', async (t) => {
  const id = 802
  const { dir, dbPath, row } = makeLibrary(id)
  t.after(() => cleanup(dir, dbPath))
  resetMigrateState()

  const srcRel = 'icloud/2026/01/02/V1.MOV'
  const toRel = 'import/2026/01/02/V1.MOV'
  const srcAbs = path.join(row.library_root, srcRel)
  fs.mkdirSync(path.dirname(srcAbs), { recursive: true })
  fs.writeFileSync(srcAbs, '0123456789')
  const st = fs.statSync(srcAbs)
  const db = getDb()
  db.prepare(
    `INSERT INTO assets
       (id, file_path, type, filename, source, file_size, file_mtime,
        taken_at_utc, taken_at_local, tz_offset_minutes, tz_source,
        date_source, date_confidence, date_precision)
     VALUES (1, ?, 'video', 'V1.MOV', 'icloud', ?, ?,
             '2026-01-02T00:00:00.000Z', '2026-01-02T08:00:00.000', 480, 'test',
             'test', 'high', 'second')`,
  ).run(srcRel, st.size, Math.trunc(st.mtimeMs))

  // 预置一条「云端已删、本地未搬」的补搬台账：startApply 只做本地 rename，不碰云端/icloudpd
  const batchesDir = path.join(row.cache_dir, 'migrate-batches')
  fs.mkdirSync(batchesDir, { recursive: true })
  const prevBatchId = '20260101-000000-fix1'
  fs.writeFileSync(
    path.join(batchesDir, `${prevBatchId}.json`),
    JSON.stringify({
      batchId: prevBatchId,
      libraryId: id,
      startedAt: '2026-01-01T00:00:00.000Z',
      finishedAt: '2026-01-01T00:00:05.000Z',
      ackAt: null,
      entries: [
        {
          id: 1,
          filename: 'V1.MOV',
          size: st.size,
          dateTaken: '2026-01-02T08:00:00.000',
          fromPath: srcRel,
          toPath: toRel,
          cloudDeleted: true,
          status: 'failed',
          error: '预置失败，等待补搬',
          at: '2026-01-01T00:00:00.000Z',
        },
      ],
    }),
  )

  clearPrecheck()
  verdictStore.bindLibrary(id)
  verdictStore.set(1, { kind: 'ok', at: Date.now(), runId: 'test' })

  // 监听先常驻：后面迁移必须原地进维护模式，代数不变
  startWatcher()
  const gen = currentWatcherGeneration()
  assert.equal(isWatcherActive(), true)

  // 领域层租约冲突：云端对齐持有租约时，startApply 必须在写批次前拒绝
  const held = acquireLibraryOperation(id, 'clouddiff')
  assert.equal(held.ok, true)
  try {
    const blocked = startApply([1])
    assert.equal(blocked.ok, false)
    assert.equal(blocked.status, 409)
    assert.match(blocked.error ?? '', /云端对齐检查执行中.*再迁移/)
    assert.equal(libraryOperationHolder(id), 'clouddiff')
    assert.equal(migrateState.status, 'idle')
    assert.equal(fs.existsSync(srcAbs), true, '被拒绝不得移动文件')
  } finally {
    if (held.ok) held.lease.release()
  }

  const started = startApply([1])
  assert.equal(started.ok, true)
  assert.equal(libraryOperationHolder(id), 'migrate', '执行受理后立即持有同库操作租约')

  for (let i = 0; i < 600; i++) {
    if (libraryOperationHolder(id) === null) break
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.equal(migrateState.status, 'done')
  assert.equal(libraryOperationHolder(id), null, '任务终态必须释放租约')
  assert.equal(isWatcherActive(), true, '搬迁后监听仍常驻')
  assert.equal(currentWatcherGeneration(), gen, '迁移进出维护模式不得 stop/重建 watcher')
  assert.equal(isWatcherMaintenance(), false, '任务结束后 watcher 应已退出维护模式')
  assert.equal(hasWatcherDeferredDirty(), false)

  const destAbs = path.join(row.library_root, toRel)
  assert.equal(fs.existsSync(destAbs), true, '文件应搬到导入目录')
  assert.equal(fs.existsSync(srcAbs), false, '原路径文件应已移走')
  const after = db.prepare(`SELECT source, file_path FROM assets WHERE id = 1`).get() as {
    source: string
    file_path: string
  }
  assert.equal(after.source, 'import')
  assert.equal(after.file_path.replace(/\\/g, '/'), toRel)
})
