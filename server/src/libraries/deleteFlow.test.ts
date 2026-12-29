/**
 * 删库与在途缩略图任务的竞态回归测试（2026-12-18）
 *
 * 背景：assertIdle 只拦导入/同步/对齐/迁移/扫描这几类长任务，缩略图生成不在其中。
 * deleteLibraryFlow 之前先关库/删目录，只调用 clearThumbnailQueue 标记取消——但已经进入
 * ensureThumbnail 的在途任务无法被标记取消，仍会读库、写 thumbs 目录；在 Windows 上
 * 可能让 rm 报 EBUSY/ENOTEMPTY，甚至删完目录后又被任务重建缓存目录。
 *
 * 该用例用一个被门闩挂住的缩略图任务模拟在途生成：删库必须等它结束后才删除缓存目录，
 * 且在它结束前缓存目录、注册记录必须保持完好。
 */
import test, { afterEach, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { config } from '../config.js'
import { closeMetaDb, getLibraryById, getMetaDb } from '../db/libraries.js'
import { libraryPathsOf, runWithLibrary } from '../core/libraryRuntime.js'
import { bootstrapTestSuper } from '../test-utils/users.js'
import { resetCountCache } from './counts.js'
import { deleteLibraryFlow } from './deleteFlow.js'
import { forgetLibraryActivation } from '../core/libraryLifecycle.js'
import { clearThumbnailQueue, runInteractiveThumbnail, waitForThumbnailIdle } from '../pipeline/queue.js'
import {
  resetSyncProcessGuardForTest,
  setSyncProcessGuardDefaultDepsForTest,
} from '../icloudpd/syncProcessGuard.js'
import { stubNoResidualSyncProcessesForTest } from '../test-utils/syncProcessGuard.js'

beforeEach(() => {
  stubNoResidualSyncProcessesForTest()
})

afterEach(() => {
  resetSyncProcessGuardForTest()
})

test('删库会等待目标库在途缩略图结束，期间不提前删除缓存目录', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'delete-thumb-race-'))
  const originalMeta = config.metaDbPath
  closeMetaDb()
  resetCountCache()
  config.metaDbPath = path.join(tmp, 'meta.db')

  const libraryRoot = path.join(tmp, 'photos')
  const cacheDir = path.join(tmp, 'cache')
  fs.mkdirSync(libraryRoot, { recursive: true })
  fs.mkdirSync(path.join(cacheDir, 'cookies'), { recursive: true })

  const owner = bootstrapTestSuper()
  getMetaDb()
    .prepare(
      `INSERT INTO libraries (id, name, library_root, cache_dir, cookie_dir, account, auth_status, created_at, owner_user_id)
       VALUES (1, '删库竞态测试库', ?, ?, ?, NULL, 'none', ?, ?)`,
    )
    .run(libraryRoot, cacheDir, path.join(cacheDir, 'cookies'), new Date().toISOString(), owner.id)

  const lib = getLibraryById(1)!
  const paths = libraryPathsOf(lib)

  let releaseThumb: () => void = () => {}
  let markStarted: () => void = () => {}
  const started = new Promise<void>((resolve) => {
    markStarted = resolve
  })

  const thumbTask = runWithLibrary(paths, () =>
    runInteractiveThumbnail(async () => {
      markStarted()
      await new Promise<void>((resolve) => {
        releaseThumb = resolve
      })
    }),
  )

  try {
    await started

    const deleting = deleteLibraryFlow(lib, false)
    // 给删库流程足够时间推进到等待点：此时缓存目录、注册记录都不能被提前删掉
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.equal(fs.existsSync(cacheDir), true, '在途缩略图未结束前，缓存目录必须保留')
    assert.ok(getLibraryById(1), '在途缩略图未结束前，库注册记录必须保留')

    releaseThumb()
    await thumbTask
    const result = await deleting
    assert.equal(result.status, 200, `删库应成功，实际：${JSON.stringify(result.body)}`)
    assert.equal(fs.existsSync(cacheDir), false, '在途任务结束后缓存目录应被删除')
    assert.equal(getLibraryById(1), null, '库注册记录应已删除')
  } finally {
    releaseThumb()
    clearThumbnailQueue(1)
    await waitForThumbnailIdle()
    forgetLibraryActivation(1)
    closeMetaDb()
    config.metaDbPath = originalMeta
    resetCountCache()
    try {
      fs.rmSync(tmp, { recursive: true, force: true })
    } catch {
      // Windows 偶发占用
    }
  }
})

test('删库前残留 icloudpd 清理失败 → 中止删库，不删目录也不删注册记录', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'delete-residual-proc-'))
  const originalMeta = config.metaDbPath
  closeMetaDb()
  resetCountCache()
  config.metaDbPath = path.join(tmp, 'meta.db')

  const libraryRoot = path.join(tmp, 'photos')
  const cacheDir = path.join(tmp, 'cache')
  const cookieDir = path.join(cacheDir, 'cookies')
  fs.mkdirSync(libraryRoot, { recursive: true })
  fs.mkdirSync(cookieDir, { recursive: true })
  fs.writeFileSync(path.join(libraryRoot, 'keep.jpg'), 'x')

  const owner = bootstrapTestSuper()
  getMetaDb()
    .prepare(
      `INSERT INTO libraries (id, name, library_root, cache_dir, cookie_dir, account, auth_status, created_at, owner_user_id)
       VALUES (1, '删库残留进程测试库', ?, ?, ?, NULL, 'none', ?, ?)`,
    )
    .run(libraryRoot, cacheDir, cookieDir, new Date().toISOString(), owner.id)
  const lib = getLibraryById(1)!

  const icloudDir = path.join(libraryRoot, 'icloud')
  const cmd =
    `"C:\\vendor\\icloudpd-job-runner.exe" --parent-pid 9999 -- ` +
    `"C:\\vendor\\icloudpd.exe" --directory "${icloudDir}" --cookie-directory "${cookieDir}"`
  try {
    setSyncProcessGuardDefaultDepsForTest({
      listProcesses: () => ({
        ok: true,
        processes: [
          {
            pid: 4321,
            parentPid: 9999,
            name: 'icloudpd-job-runner.exe',
            executablePath: null,
            commandLine: cmd,
            createdAtMs: 100,
          },
        ],
      }),
      killProcessTree: () => true, // 模拟 taskkill 无效，进程仍在
      sleep: () => {},
    })
    const result = await deleteLibraryFlow(lib, true)
    assert.equal(result.status, 409, `清理失败必须中止删库，实际：${JSON.stringify(result.body)}`)
    assert.match(String(result.body.error), /4321/)
    assert.equal(fs.existsSync(cacheDir), true, '缓存目录不能被删除')
    assert.equal(fs.existsSync(path.join(libraryRoot, 'keep.jpg')), true, '照片目录不能被删除')
    assert.ok(getLibraryById(1), '库注册记录必须保留')
  } finally {
    setSyncProcessGuardDefaultDepsForTest(null)
    resetSyncProcessGuardForTest()
    forgetLibraryActivation(1)
    closeMetaDb()
    config.metaDbPath = originalMeta
    resetCountCache()
    try {
      fs.rmSync(tmp, { recursive: true, force: true })
    } catch {
      // Windows 偶发占用
    }
  }
})
