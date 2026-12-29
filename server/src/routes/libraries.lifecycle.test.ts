/**
 * 照片库懒初始化与管理类请求的边界（2026-12-18）
 *
 * 问题：registerLibraryLifecycle 对所有 owner 请求都会 ensureLibraryActivated（建目录、
 * 起 watcher、触发启动扫描）。服务重启后直接删除一个从未访问过的库时，DELETE 请求会先
 * 激活它并启动扫描，随后删库守卫看到扫描进行中返回 409；转移归属/改配置也会无谓启动运行时。
 *
 * 约定：DELETE 库、转移归属、修改库配置属于管理类操作，不触发懒初始化；但删除中的
 * LIBRARY_DELETING 锁仍要先检查（并发删除/删除中请求仍被拒）。
 */
import test, { afterEach, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Fastify from 'fastify'
import { config } from '../config.js'
import { closeMetaDb, getLibraryById, getMetaDb } from '../db/libraries.js'
import { closeDb } from '../db/index.js'
import { registerValidation } from '../core/validation.js'
import { issueSession } from '../core/registry/sessions.js'
import { bootstrapTestSuper } from '../test-utils/users.js'
import { registerSession } from '../http/session.js'
import { registerLibraryScope } from '../http/library-scope.js'
import {
  activatedLibraryIds,
  forgetLibraryActivation,
  registerLibraryLifecycle,
} from '../core/libraryLifecycle.js'
import { resetWatchersForTest } from '../scanner/watcher.js'
import { resetCountCache } from '../libraries/counts.js'
import { registerLibraryRoutes } from './libraries.js'
import { resetSyncProcessGuardForTest } from '../icloudpd/syncProcessGuard.js'
import { stubNoResidualSyncProcessesForTest } from '../test-utils/syncProcessGuard.js'

const REMOTE = '192.168.1.79'

beforeEach(() => {
  stubNoResidualSyncProcessesForTest()
})

afterEach(() => {
  resetSyncProcessGuardForTest()
})

test('从未访问过的库：直接 DELETE 不触发懒初始化/启动扫描，一次删成功', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'libdel-lifecycle-'))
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
       VALUES (1, '未访问测试库', ?, ?, ?, NULL, 'none', ?, ?)`,
    )
    .run(libraryRoot, cacheDir, path.join(cacheDir, 'cookies'), new Date().toISOString(), owner.id)
  const token = issueSession(owner.id, 'test').token

  const app = Fastify({ logger: false })
  registerValidation(app)
  await registerSession(app)
  await registerLibraryScope(app)
  await registerLibraryLifecycle(app)
  await registerLibraryRoutes(app)
  await app.ready()

  try {
    assert.equal(activatedLibraryIds().includes(1), false, '测试前库不应已激活')

    const res = await app.inject({
      method: 'DELETE',
      url: '/api/libraries/1',
      remoteAddress: REMOTE,
      cookies: { plib_sid: token },
      payload: { removePhotos: false },
    })

    assert.equal(res.statusCode, 200, `首次删除应直接成功，实际：${res.statusCode} ${res.body}`)
    assert.equal(activatedLibraryIds().includes(1), false, '管理类 DELETE 不应激活库')
    assert.equal(getLibraryById(1), null, '库注册记录应已删除')
    assert.equal(fs.existsSync(cacheDir), false, '缓存目录应已删除')
  } finally {
    await app.close()
    resetWatchersForTest()
    forgetLibraryActivation(1)
    resetCountCache()
    closeDb()
    closeMetaDb()
    config.metaDbPath = originalMeta
    try {
      fs.rmSync(tmp, { recursive: true, force: true })
    } catch {
      // Windows 偶发占用
    }
  }
})
