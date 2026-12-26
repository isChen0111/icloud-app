/**
 * 云端对齐检查：每库操作租约门禁与释放集成测试
 *
 * 钉住：
 *   ① 启动对比（会占用该库 iCloud 会话/扫描本地）在领域层原子抢占同库操作租约；
 *   ② 清理（同步删本地文件与 DB 行）同样受租约保护；
 *   ③ 后台 job 结束（含启动失败错误终态）后租约必须释放。
 */
import test, { afterEach } from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import type { LibraryRow } from '../db/libraries.js'

const { config } = await import('../config.js')
const metaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clouddiff-lease-meta-'))
config.metaDbPath = path.join(metaDir, 'meta.db')

const { getMetaDb, getLibraryById } = await import('../db/libraries.js')
const { libraryPathsOf, runWithLibrary } = await import('../core/libraryRuntime.js')
const { acquireLibraryOperation, libraryOperationHolder, resetLibraryOperationLeasesForTest } =
  await import('../core/libraryOperationLease.js')
const { closeDbFor } = await import('../db/index.js')
const { applyCleanup, startCloudDiff } = await import('./index.js')
const { cloudDiffState, resetCloudDiffState } = await import('./state.js')

afterEach(() => {
  resetLibraryOperationLeasesForTest()
})

const BASE_ROW: LibraryRow = {
  id: 1,
  name: 'clouddiff-lease',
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

function makeLibrary(id: number): { dir: string; paths: ReturnType<typeof libraryPathsOf> } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `clouddiff-lease-${id}-`))
  const root = path.join(dir, 'lib')
  const cache = path.join(dir, 'cache')
  const cookie = path.join(dir, 'cookies')
  fs.mkdirSync(path.join(root, 'icloud'), { recursive: true })
  fs.mkdirSync(path.join(root, 'import'), { recursive: true })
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
  return { dir, paths: libraryPathsOf(getLibraryById(id)!) }
}

function cleanup(dir: string, paths: ReturnType<typeof libraryPathsOf>): void {
  closeDbFor(paths.dbPath)
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}

test('startCloudDiff：同库租约冲突 409，任务结束（含失败）释放租约', async (t) => {
  const id = 901
  const { dir, paths } = makeLibrary(id)
  t.after(() => cleanup(dir, paths))

  await runWithLibrary(paths, async () => {
    // 监听/认证等互斥先由路由层提前提示；这里验证领域层最终守卫能挡住并发入口
    const held = acquireLibraryOperation(id, 'migrate')
    assert.equal(held.ok, true)
    try {
      const blocked = startCloudDiff()
      assert.equal(blocked.ok, false)
      assert.match(blocked.message, /视频迁移执行中.*再对比/)
      assert.equal(libraryOperationHolder(id), 'migrate', '被拒的对比不得破坏既有租约')
      assert.equal(cloudDiffState.status, 'idle', '被拒后不得留下 running 状态')
    } finally {
      if (held.ok) held.lease.release()
    }

    const prevExe = config.icloudpdExe
    try {
      // 指向不存在的可执行文件：本地扫描会完成，云端清单启动失败 → error 终态
      config.icloudpdExe = path.join(dir, 'no-such-icloudpd.exe')
      resetCloudDiffState()
      const started = startCloudDiff()
      assert.equal(started.ok, true)
      assert.equal(libraryOperationHolder(id), 'clouddiff', '启动瞬间即持有同库操作租约')

      for (let i = 0; i < 800; i++) {
        if (libraryOperationHolder(id) === null) break
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      assert.equal(cloudDiffState.status, 'error', 'icloudpd 启动失败应落 error 终态')
      assert.equal(libraryOperationHolder(id), null, '后台 job 结束必须释放租约')
    } finally {
      config.icloudpdExe = prevExe
    }
  })
})

test('applyCleanup：同库租约冲突 409，正常路径无论成功失败都释放租约', async (t) => {
  const id = 902
  const { dir, paths } = makeLibrary(id)
  t.after(() => cleanup(dir, paths))

  await runWithLibrary(paths, async () => {
    resetCloudDiffState()
    const held = acquireLibraryOperation(id, 'sync')
    assert.equal(held.ok, true)
    try {
      const blocked = applyCleanup('run-x', [1])
      assert.equal(blocked.ok, false)
      if (!blocked.ok) {
        assert.equal(blocked.status, 409)
        assert.match(blocked.error, /同步任务执行中.*再对比/)
      }
      assert.equal(libraryOperationHolder(id), 'sync')
    } finally {
      if (held.ok) held.lease.release()
    }

    // 没有本地报告：应正常进入业务校验并返回 409（报告过期），且 finally 释放租约
    const missing = applyCleanup('run-x', [1])
    assert.equal(missing.ok, false)
    if (!missing.ok) {
      assert.equal(missing.status, 409)
      assert.match(missing.error, /对比结果已过期/)
    }
    assert.equal(libraryOperationHolder(id), null, 'applyCleanup 结束后必须释放租约')
  })
})
