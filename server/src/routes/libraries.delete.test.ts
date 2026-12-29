/**
 * 删库时的「导入照片会永久丢失」保护（S4，2026-12-14）
 *
 * 为什么这条护栏比文案重要：库里的照片分两类，删掉的后果完全不同——
 *   - `source = 'icloud'`：iCloud 同步下来的副本，云端有原件，删了能再同步回来
 *   - `source = 'import'`：上传或本机迁移进来的，**云端没有原件**，删了就永久没了
 *
 * 原来的删除弹窗只有一句「云端 iCloud 原片永不删除」。这句话对导入库来说是**假的**：
 * 用户勾了「同时删除照片副本」，看到这句会以为云端还有备份，结果删的是唯一一份。
 *
 * 所以把判断放到后端强制：`removePhotos=true` + 库里存在导入资产 + 没有
 * `confirmImportLoss=true` → 409，并且**必须发生在任何 rm 之前**。
 * 前端文案哪天被改坏了，这条仍然会拦住。
 *
 * 断言的重点不是错误码，而是「目录还在」——409 之后照片根必须完好无损。
 */
import test, { afterEach, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import Fastify from 'fastify'
import { config } from '../config.js'
import { closeMetaDb, getMetaDb } from '../db/libraries.js'
import { registerValidation } from '../core/validation.js'
import { setPassword } from '../core/registry/users.js'
import { issueSession } from '../core/registry/sessions.js'
import { bootstrapTestSuper } from '../test-utils/users.js'
import { registerSession } from '../http/session.js'
import { registerLibraryScope } from '../http/library-scope.js'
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

interface Harness {
  app: ReturnType<typeof Fastify>
  token: string
  libId: number
  libraryRoot: string
  cacheDir: string
  done: () => void
}

/**
 * 造一个带真实 `library.db` 的库，里面有指定来源的资产。
 *
 * 用真的 SQLite 文件而不是 mock：`countAssets` 读的是库文件本身，
 * mock 掉它这条测试就只能证明「我调了这个函数」，证明不了数字对不对。
 */
async function setup(
  assets: Array<{ source: 'icloud' | 'import'; type?: 'photo' | 'video' }>,
): Promise<Harness> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'libdel-'))
  const original = config.metaDbPath
  closeMetaDb()
  resetCountCache()
  config.metaDbPath = path.join(tmp, 'meta.db')

  const owner = bootstrapTestSuper()
  setPassword(owner.id, 'owner-del7-291')

  const libraryRoot = path.join(tmp, 'photos1')
  const cacheDir = path.join(tmp, 'lib1')
  fs.mkdirSync(path.join(libraryRoot, 'import', '2026', '01', '01'), { recursive: true })
  fs.mkdirSync(path.join(cacheDir, 'cookies'), { recursive: true })

  getMetaDb()
    .prepare(
      `INSERT INTO libraries (id, name, library_root, cache_dir, cookie_dir, account, auth_status, created_at, owner_user_id)
       VALUES (1, '待删的库', ?, ?, ?, NULL, 'none', ?, ?)`,
    )
    .run(libraryRoot, cacheDir, path.join(cacheDir, 'cookies'), new Date().toISOString(), owner.id)

  // 最小的 assets 表：countAssets 只用到 source / type / dup_of / file_path
  const db = new Database(path.join(cacheDir, 'library.db'))
  db.exec(`
    CREATE TABLE assets (
      file_path TEXT PRIMARY KEY,
      type      TEXT,
      source    TEXT,
      dup_of    INTEGER
    )
  `)
  const insert = db.prepare(`INSERT INTO assets (file_path, type, source, dup_of) VALUES (?, ?, ?, NULL)`)
  assets.forEach((a, i) => {
    insert.run(`${a.source}/2026/01/01/f${i}.jpg`, a.type ?? 'photo', a.source)
  })
  db.close()

  // 照片根里真的放文件：用来证明「409 之后照片还在」
  fs.writeFileSync(path.join(libraryRoot, 'import', '2026', '01', '01', 'keep.jpg'), 'x')

  const app = Fastify({ logger: false })
  registerValidation(app)
  // 必须 await：这两个是 async，里面的 onRequest 钩子要在 inject 之前挂上。
  // 用 void 会得到「Promise resolution is still pending」——请求已经发出去了，钩子还没装好。
  await registerSession(app)
  await registerLibraryScope(app)
  await registerLibraryRoutes(app)

  return {
    app,
    token: issueSession(owner.id, 'test').token,
    libId: 1,
    libraryRoot,
    cacheDir,
    done: () => {
      closeMetaDb()
      config.metaDbPath = original
      try {
        fs.rmSync(tmp, { recursive: true, force: true })
      } catch {
        // Windows 偶发占用
      }
    },
  }
}

test('删库：库里有导入照片时，不确认就 409，且照片根完好', async () => {
  const h = await setup([{ source: 'icloud' }, { source: 'import' }, { source: 'import' }])
  await h.app.ready()
  try {
    const res = await h.app.inject({
      method: 'DELETE',
      url: `/api/libraries/${h.libId}`,
      remoteAddress: REMOTE,
      cookies: { plib_sid: h.token },
      payload: { removePhotos: true },
    })

    assert.equal(res.statusCode, 409)
    const body = res.json() as {
      code?: string
      error: string
      details?: { imported: { photos: number; videos: number }; icloud: { photos: number } }
    }
    assert.equal(body.code, 'IMPORT_ASSETS_WILL_BE_LOST')
    // 文案要给出具体数字，而不是笼统的「有些照片」
    assert.match(body.error, /2 个/)
    assert.equal(body.details?.imported.photos, 2)
    assert.equal(body.details?.icloud.photos, 1)

    // 最关键的一条：校验必须在任何 rm 之前。库目录与照片必须都还在。
    assert.ok(fs.existsSync(h.libraryRoot), '照片根不能被删')
    assert.ok(
      fs.existsSync(path.join(h.libraryRoot, 'import', '2026', '01', '01', 'keep.jpg')),
      '导入的照片必须原样保留',
    )
    assert.ok(fs.existsSync(path.join(h.cacheDir, 'library.db')), '缓存也不能被删')
    // 注册记录还在，库仍可见
    assert.ok(getMetaDb().prepare(`SELECT id FROM libraries WHERE id = ?`).get(h.libId))
  } finally {
    await h.app.close()
    h.done()
  }
})

test('删库：显式确认后才真的删（confirmImportLoss=true）', async () => {
  const h = await setup([{ source: 'import' }, { source: 'import' }])
  await h.app.ready()
  try {
    const res = await h.app.inject({
      method: 'DELETE',
      url: `/api/libraries/${h.libId}`,
      remoteAddress: REMOTE,
      cookies: { plib_sid: h.token },
      payload: { removePhotos: true, confirmImportLoss: true },
    })
    assert.equal(res.statusCode, 200, `确认后应成功，实际 ${res.statusCode} ${res.body}`)
    assert.equal(fs.existsSync(h.libraryRoot), false, '确认后照片根应被删除')
    assert.equal(getMetaDb().prepare(`SELECT id FROM libraries WHERE id = ?`).get(h.libId), undefined)
  } finally {
    await h.app.close()
    h.done()
  }
})

test('删库：纯 iCloud 库不需要额外确认（云端有原件，能再同步回来）', async () => {
  const h = await setup([{ source: 'icloud' }, { source: 'icloud' }, { source: 'icloud', type: 'video' }])
  await h.app.ready()
  try {
    const res = await h.app.inject({
      method: 'DELETE',
      url: `/api/libraries/${h.libId}`,
      remoteAddress: REMOTE,
      cookies: { plib_sid: h.token },
      payload: { removePhotos: true },
    })
    // 这个库没有导入资产 → 不该要走第二道确认
    assert.equal(res.statusCode, 200, `纯 iCloud 库不该被拦，实际 ${res.statusCode} ${res.body}`)
    assert.equal(fs.existsSync(h.libraryRoot), false)
  } finally {
    await h.app.close()
    h.done()
  }
})

test('删库：不勾 removePhotos 时永远不拦，也不碰照片根', async () => {
  const h = await setup([{ source: 'import' }, { source: 'import' }])
  await h.app.ready()
  try {
    const res = await h.app.inject({
      method: 'DELETE',
      url: `/api/libraries/${h.libId}`,
      remoteAddress: REMOTE,
      cookies: { plib_sid: h.token },
      payload: { removePhotos: false },
    })
    assert.equal(res.statusCode, 200)
    // 只删注册与缓存；照片根原样留着（这正是「安全默认值」的意义）
    assert.ok(fs.existsSync(h.libraryRoot), '不勾删照片时，照片根必须保留')
    assert.ok(getMetaDb().prepare(`SELECT id FROM libraries WHERE id = ?`).get(h.libId) === undefined)
  } finally {
    await h.app.close()
    h.done()
  }
})

test('删库：已确认的重复项不算「会丢失的导入照片」', async () => {
  const h = await setup([{ source: 'import' }, { source: 'icloud' }])
  await h.app.ready()
  try {
    // 把那条 import 标成重复项（它和 icloud/ 里那份是同一张，已人工确认）
    const db = new Database(path.join(h.cacheDir, 'library.db'))
    db.prepare(`UPDATE assets SET dup_of = 1 WHERE source = 'import'`).run()
    db.close()
    resetCountCache()

    const res = await h.app.inject({
      method: 'DELETE',
      url: `/api/libraries/${h.libId}`,
      remoteAddress: REMOTE,
      cookies: { plib_sid: h.token },
      payload: { removePhotos: true },
    })
    // 重复项不计入（与照片墙、库卡片数字口径一致），所以剩下的全是 iCloud 副本
    assert.equal(res.statusCode, 200, `重复项不该算作独占资产，实际 ${res.statusCode} ${res.body}`)
  } finally {
    await h.app.close()
    h.done()
  }
})
