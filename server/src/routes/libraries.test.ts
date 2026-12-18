/**
 * 切库/删除守卫单元测试（审查 P1：在途扫描时拒绝切库/删除，防旧扫描经 getDb()
 * 动态代理写入新库、删除对账删空新库资产）。
 *
 * assertIdle 是纯守卫函数（core/jobs.ts，阶段 3-2 从 routes/libraries.ts 迁入；文案逐字未改），
 * 其状态来源 syncState（icloudpd/state.ts 单例）与 scanProgress（scanner/state.ts）
 * 均为模块级导出对象，测试直接改写状态验证 409 文案与放行分支。
 */
import { testInLibrary as test } from '../test-utils/libraryScope.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { countAssetsCached, countCacheToken, resetCountCache } from '../libraries/counts.js'
import { bumpDataVersion, getDataVersion, resetDataVersionCacheForTest } from '../db/dataVersion.js'
import { syncState, resetSyncState } from '../icloudpd/state.js'
import { cloudDiffState, resetCloudDiffState } from '../clouddiff/state.js'
import { migrateState } from '../migrate/state.js'
import { assertIdle } from '../core/jobs.js'
import { importState, importStateOf, resetImportState } from '../import/state.js'
import { scanProgress, scanProgressOf } from '../scanner/state.js'
import { newSession, authStatus, stopAuth, stopAuthForLibrary } from '../icloudpd/auth.js'

function resetBusyState(): void {
  resetSyncState()
  resetCloudDiffState()
  resetImportState()
  migrateState.status = 'idle'
  migrateState.libraryId = 0
  migrateState.message = ''
  scanProgress.status = 'idle'
  scanProgress.libraryId = 0
  scanProgress.message = ''
}

test('assertIdle：空闲（无同步、无扫描）→ 删除/转移均放行', () => {
  resetBusyState()
  assert.equal(assertIdle('transfer'), null)
  assert.equal(assertIdle('delete'), null)
})

test('assertIdle：同步任务执行中 → 转移/删除 409 文案', () => {
  resetBusyState()
  syncState.status = 'running'
  assert.match(assertIdle('transfer')!, /同步任务执行中.*转移照片库/)
  assert.match(assertIdle('delete')!, /同步任务执行中.*删除照片库/)

  resetBusyState()
  syncState.status = 'waiting_retry'
  assert.match(assertIdle('transfer')!, /同步任务执行中/)
})

test('assertIdle：在途扫描（P1）→ 转移/删除 409 文案', () => {
  resetBusyState()
  scanProgress.status = 'scanning'
  assert.equal(assertIdle('transfer'), '照片库扫描进行中，请稍候再转移')
  assert.equal(assertIdle('delete'), '照片库扫描进行中，请稍候再删除')
  assert.equal(assertIdle('delete-asset'), '照片库扫描进行中，请稍候再删除照片')
})

test('assertIdle：同步与扫描同时忙 → 同步守卫优先（先报同步）', () => {
  resetBusyState()
  syncState.status = 'running'
  scanProgress.status = 'scanning'
  assert.match(assertIdle('transfer')!, /同步任务执行中/)
  assert.match(assertIdle('delete')!, /同步任务执行中/)
})

test('assertIdle：扫描结束（error/done 态）→ 放行', () => {
  resetBusyState()
  scanProgress.status = 'error'
  assert.equal(assertIdle('transfer'), null)
  scanProgress.status = 'done'
  assert.equal(assertIdle('delete'), null)
})

/**
 * 库名注入（2026-12-13，1.5-4）：多库之后「正在同步」不说是哪个库，
 * 用户看到 409 不知道该等哪一边。守卫本身保持纯函数，名字由路由注入 ——
 * 不注入时必须退回旧文案（否则单测会读到本机真实库名，文案断言全碎）。
 */
test('assertIdle：注入库名 → 文案带库名；不注入 → 保持旧文案', () => {
  resetBusyState()
  syncState.status = 'running'
  syncState.libraryId = 7

  // 不注入：旧文案（单测与无库场景）
  assert.equal(assertIdle('transfer'), '同步任务执行中，请先等待完成或取消后再转移照片库')

  // 注入：前缀带「照片库「名」」，且解析器收到的是**同步任务所属库**的 id
  const seen: (number | null)[] = []
  const named = assertIdle('transfer', {
    nameOf: (id: number | null) => {
      seen.push(id)
      return '家庭相册'
    },
  })
  assert.equal(named, '照片库「家庭相册」同步任务执行中，请先等待完成或取消后再转移照片库')
  assert.deepEqual(seen, [7], '同步守卫应把 syncState.libraryId 交给解析器')

  // 解析器返回 null（库已删/查不到）→ 不能出现空括号
  const unnamed = assertIdle('delete', { nameOf: () => null })
  assert.equal(unnamed, '同步任务执行中，请先等待完成或取消后再删除照片库')

  resetBusyState()
})

test('assertIdle：各任务按自身 libraryId 取库名，扫描带库名时不重复「照片库」', () => {
  resetBusyState()
  const nameOf = (id: number | null): string | null => (id === 1 ? '我的相册' : id === 6 ? 'w d zp' : null)

  importState.status = 'running'
  importState.libraryId = 1
  assert.equal(
    assertIdle('transfer', { nameOf }),
    '照片库「我的相册」正在导入照片，请等待完成或取消再转移照片库',
  )

  resetBusyState()
  cloudDiffState.status = 'running'
  cloudDiffState.libraryId = 1
  assert.equal(
    assertIdle('transfer', { nameOf }),
    '照片库「我的相册」云端对齐检查执行中，请先等待完成或取消后再转移照片库',
  )
  assert.equal(
    assertIdle('delete', { nameOf }),
    '照片库「我的相册」云端对齐检查执行中，请先等待完成或取消后再删除照片库',
  )

  resetBusyState()
  migrateState.status = 'running'
  migrateState.libraryId = 1
  assert.equal(
    assertIdle('transfer', { nameOf }),
    '照片库「我的相册」视频迁移执行中，请先等待完成或停止后再转移照片库',
  )

  resetBusyState()
  scanProgress.status = 'scanning'
  scanProgress.libraryId = 1
  assert.equal(assertIdle('transfer', { nameOf }), '照片库「我的相册」扫描进行中，请稍候再转移')
  assert.equal(assertIdle('delete-asset', { nameOf }), '照片库「我的相册」扫描进行中，请稍候再删除照片')
  resetBusyState()
})

/* ============ countAssetsCached：库计数缓存 ============ */

/** 造一个有 assets 表的临时 library.db，返回路径 */
function makeLibraryDb(dir: string): string {
  const dbPath = path.join(dir, 'library.db')
  const db = new Database(dbPath)
  db.exec(`CREATE TABLE assets (id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL, source TEXT)`)
  db.close()
  return dbPath
}

/** 往库里的 assets 表插入 n 行指定类型 */
function insertAssets(dbPath: string, type: string, n = 1, source: string | null = null): void {
  const db = new Database(dbPath)
  const stmt = db.prepare(`INSERT INTO assets (type, source) VALUES (?, ?)`)
  for (let i = 0; i < n; i++) stmt.run(type, source)
  db.close()
}

/**
 * 计数断言 helper。
 *
 * 2026-12-05 起 countAssetsCached 返回「总量 + 两来源拆分」，到处写四层 deepEqual
 * 会让每个用例都变成噪音；这里只硬校验总量，来源拆分按需断言。
 */
function assertCounts(
  actual: ReturnType<typeof countAssetsCached>,
  expected: {
    photos: number
    videos: number
    icloud?: { photos: number; videos: number }
    imported?: { photos: number; videos: number }
  },
): void {
  assert.equal(actual.photos, expected.photos, '照片总量')
  assert.equal(actual.videos, expected.videos, '视频总量')
  if (expected.icloud) assert.deepEqual(actual.icloud, expected.icloud, 'iCloud 来源拆分')
  if (expected.imported) assert.deepEqual(actual.imported, expected.imported, '导入来源拆分')
}

function withTempDir(fn: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lib-count-'))
  try {
    fn(dir)
  } finally {
    // 临时目录在 os.tmpdir 下，不受仓库内删除限制
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

test('countAssetsCached：同 token 命中缓存，不重新读库', () => {
  withTempDir((dir) => {
    resetCountCache()
    const dbPath = path.join(dir, 'library.db') // 先不存在

    // 第一次：库还没建 → 0/0，并写入缓存
    assertCounts(countAssetsCached(dbPath, 't1'), { photos: 0, videos: 0 })

    // 造库并插入 3 张照片
    makeLibraryDb(dir)
    insertAssets(dbPath, 'photo', 3)

    // 同 token：仍返回缓存里的 0（证明没有重新打开数据库）
    assertCounts(countAssetsCached(dbPath, 't1'), { photos: 0, videos: 0 })

    // 换 token：重算，读到真实值
    assertCounts(countAssetsCached(dbPath, 't2'), { photos: 3, videos: 0 })
  })
})

test('countAssetsCached：口径与主页一致（photo + live 计入照片，video 单列）', () => {
  withTempDir((dir) => {
    resetCountCache()
    makeLibraryDb(dir)
    const dbPath = path.join(dir, 'library.db')
    insertAssets(dbPath, 'photo', 2)
    insertAssets(dbPath, 'live', 3)
    insertAssets(dbPath, 'video', 1)

    assertCounts(countAssetsCached(dbPath, 'p1'), { photos: 5, videos: 1 })
  })
})

test('countAssetsCached：按来源拆分 iCloud / 导入（实况计入照片，与总量同口径）', () => {
  withTempDir((dir) => {
    resetCountCache()
    makeLibraryDb(dir)
    const dbPath = path.join(dir, 'library.db')
    insertAssets(dbPath, 'photo', 2, 'icloud')
    insertAssets(dbPath, 'live', 1, 'icloud')
    insertAssets(dbPath, 'video', 3, 'icloud')
    insertAssets(dbPath, 'photo', 4, 'import')
    insertAssets(dbPath, 'video', 1, 'import')
    // source 为 NULL（升级前入库但还没被回填的极端情形）→ 与回填口径一致，算 iCloud
    insertAssets(dbPath, 'photo', 1, null)

    assertCounts(countAssetsCached(dbPath, 'src'), {
      photos: 8,
      videos: 4,
      icloud: { photos: 4, videos: 3 },
      imported: { photos: 4, videos: 1 },
    })
  })
})

test('countAssetsCached：缺 source 列的旧库按 file_path 首段拆分（与启动回填同口径）', () => {
  withTempDir((dir) => {
    resetCountCache()
    const dbPath = path.join(dir, 'library.db')
    // 2026-12-05 之前的结构：没有 source 列（非激活库不会走启动补列，只能现算）
    const db = new Database(dbPath)
    db.exec(
      `CREATE TABLE assets (id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL, file_path TEXT NOT NULL)`,
    )
    const stmt = db.prepare(`INSERT INTO assets (type, file_path) VALUES (?, ?)`)
    stmt.run('photo', 'icloud\\2026\\08\\14\\A.HEIC')
    stmt.run('live', 'icloud\\2026\\08\\14\\B.HEIC')
    stmt.run('video', 'icloud\\2026\\08\\14\\C.MOV')
    stmt.run('photo', 'import\\2026\\08\\14\\D.HEIC')
    stmt.run('video', 'import\\2026\\08\\14\\E.MOV')
    db.close()

    assertCounts(countAssetsCached(dbPath, 'legacy-src'), {
      photos: 3,
      videos: 2,
      icloud: { photos: 2, videos: 1 },
      imported: { photos: 1, videos: 1 },
    })
  })
})

test('countAssetsCached：超过 TTL 后重算', () => {
  withTempDir((dir) => {
    resetCountCache()
    const dbPath = path.join(dir, 'library.db')
    countAssetsCached(dbPath, 'ttl') // 0/0 入缓存

    makeLibraryDb(dir)
    insertAssets(dbPath, 'video', 2)

    // TTL 内仍命中
    assertCounts(countAssetsCached(dbPath, 'ttl'), { photos: 0, videos: 0 })

    // 越过 10s TTL
    const realNow = Date.now
    try {
      Date.now = () => realNow() + 10_001
      assertCounts(countAssetsCached(dbPath, 'ttl'), { photos: 0, videos: 2 })
    } finally {
      Date.now = realNow
    }
  })
})

test('countAssetsCached：resetCountCache 清空缓存后重算', () => {
  withTempDir((dir) => {
    resetCountCache()
    const dbPath = path.join(dir, 'library.db')
    countAssetsCached(dbPath, 'r1')

    makeLibraryDb(dir)
    insertAssets(dbPath, 'photo', 4)

    resetCountCache()
    assertCounts(countAssetsCached(dbPath, 'r1'), { photos: 4, videos: 0 })
  })
})

test('countCacheToken：包含数据版本/扫描状态/导入状态，runId 变化本身不换 token', () => {
  resetBusyState()
  resetCountCache()
  resetDataVersionCacheForTest()
  withTempDir((dir) => {
    const dbPath = makeLibraryDb(dir)
    const db = new Database(dbPath)
    bumpDataVersion(db)
    const v1 = getDataVersion(db)
    db.close()

    scanProgress.runId = 7
    scanProgress.status = 'idle'
    importState.status = 'running'
    const token = countCacheToken(undefined, dbPath)
    assert.equal(token, `idle:running:${v1}`)

    // 扫描轮次自增但数据版本未变：token 不变（无变化扫描不再让计数缓存失效）
    scanProgress.runId = 8
    assert.equal(countCacheToken(undefined, dbPath), token)

    // 扫描状态变化 / 数据版本变化 → token 必然变化，无需等 TTL
    scanProgress.status = 'done'
    assert.notEqual(countCacheToken(undefined, dbPath), token)
    scanProgress.status = 'idle'
    const db2 = new Database(dbPath)
    bumpDataVersion(db2)
    db2.close()
    assert.notEqual(countCacheToken(undefined, dbPath), token)
  })

  // 收尾：不留全局单例脏状态给同文件其他用例
  resetBusyState()
  scanProgress.runId = 0
  importState.status = 'idle'
  resetDataVersionCacheForTest()
})

test('countCacheToken(libraryId)：按显式库 id 取该库状态，不读当前作用域代理', () => {
  const scanA = scanProgressOf(901)
  const impA = importStateOf(901)
  const scanB = scanProgressOf(902)
  try {
    scanA.runId = 3
    scanA.status = 'scanning'
    impA.status = 'running'
    scanB.runId = 9
    scanB.status = 'idle'
    assert.equal(countCacheToken(901), 'scanning:running')
    assert.equal(countCacheToken(902), 'idle:idle')
  } finally {
    scanA.runId = 0
    scanA.status = 'idle'
    impA.status = 'idle'
    scanB.runId = 0
    scanB.status = 'idle'
  }
})

/* ============ 审查 C-15：删库只停该库的认证会话 ============ */

test('C-15：认证会话归属库隔离，删库只停目标库的会话', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lib-switch-auth-'))
  try {
    // 造一个「库 1 等待验证码」的会话
    newSession(path.join(dir, 'cookies'), 'waiting_code', '请输入发送到设备的验证码', 1)
    assert.ok(authStatus(), '前置条件：会话确实存在')

    // 删除其他库不能打断正在进行的认证（同一时刻只有一条会话，但必须按库精确释放）
    stopAuthForLibrary(2)
    assert.ok(authStatus(), '别的库删库不应停掉本库会话')

    // 删本库时才停掉；否则旧表单会继续把验证码提交到已删除目录
    stopAuthForLibrary(1)
    assert.equal(authStatus(), null, '删库必须停掉属于该库的认证会话')
  } finally {
    stopAuth()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
