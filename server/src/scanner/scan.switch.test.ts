/**
 * 扫描期间的库隔离（2026-12-15 事故的回归闸）
 *
 * 事故：旧实现里 `getDb()` 是「每次属性访问都重新解析当前库」的代理，而扫描是分钟级任务；
 * 早先只有 `lib` 快照护着遍历用的 root/cacheDir，入库那一半跟着全局 `current` 走，
 * 切库时剩下的 UPSERT 全部写进了新库。
 *
 * 多库独立运行时后，`runScan()` 在调用点捕获库路径并用 `runWithLibrary()` 把整轮扫描
 * 钉在这个库的作用域里；另一库同时做自己的数据库操作只会开自己的连接，互不影响。
 * 这个用例守的不变量：**扫描 A 期间并发操作 B，A 的行只能出现在 A，B 一行都不出现**。
 *
 * 第二个用例钉住 `runWithLibrary` 的快照契约：作用域内 `getDb()` 始终解析到绑定库，
 * 不受外层测试当前路径切换影响。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import sharp from 'sharp'
import { config } from '../config.js'
import { libraryPaths, runWithLibrary, type LibraryPaths } from '../core/libraryRuntime.js'
import { testInLibrary as test, overridePathsForTest } from '../test-utils/libraryScope.js'
import { closeDb, getDb } from '../db/index.js'
import { runScan } from './index.js'
import { scanProgressOf } from './state.js'

interface Lib {
  libraryId: number
  root: string
  cacheDir: string
  dbPath: string
}

function makeLib(base: string, name: string, libraryId: number): Lib {
  const dir = path.join(base, name)
  const lib: Lib = {
    libraryId,
    root: path.join(dir, 'photos'),
    cacheDir: path.join(dir, 'cache'),
    dbPath: path.join(dir, 'cache', 'library.db'),
  }
  fs.mkdirSync(lib.root, { recursive: true })
  fs.mkdirSync(lib.cacheDir, { recursive: true })
  return lib
}

function pathsOf(lib: Lib): LibraryPaths {
  return {
    libraryId: lib.libraryId,
    root: lib.root,
    cacheDir: lib.cacheDir,
    dbPath: lib.dbPath,
    cookieDir: path.join(lib.cacheDir, 'cookies'),
  }
}

/** 造 N 张真实 JPEG（先用 sharp 生成一张，其余 copyFile —— 只为让扫描有活干，不测画质） */
async function seedPhotos(root: string, count: number): Promise<void> {
  const dayDir = path.join(root, 'icloud', '2026', '01', '02')
  fs.mkdirSync(dayDir, { recursive: true })
  const tmpl = path.join(dayDir, '__tmpl.jpg')
  await sharp({ create: { width: 16, height: 16, channels: 3, background: '#7a7a7a' } })
    .jpeg()
    .toFile(tmpl)
  for (let i = 0; i < count; i++) {
    fs.copyFileSync(tmpl, path.join(dayDir, `IMG_${String(1000 + i)}.JPG`))
  }
  fs.rmSync(tmpl)
}

/** 轮询到条件成立（扫描异步推进，只能靠看进度） */
async function waitFor(pred: () => boolean, timeoutMs: number): Promise<void> {
  const started = Date.now()
  while (!pred()) {
    if (Date.now() - started > timeoutMs) throw new Error('等待扫描进入探测阶段超时')
    await new Promise((resolve) => setImmediate(resolve))
  }
}

function countAssets(): number {
  return (getDb().prepare(`SELECT COUNT(*) AS c FROM assets`).get() as { c: number }).c
}

test('扫描进行中并发操作另一库：A 的扫描只写 A，新库一行都不出现', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'icloud-scan-isolation-'))
  const libA = makeLib(dir, 'a', 901)
  const libB = makeLib(dir, 'b', 902)
  const originalScanLimit = config.scanLimit
  config.scanLimit = 0
  const total = 300
  try {
    await seedPhotos(libA.root, total)
    const pathsA = pathsOf(libA)
    const pathsB = pathsOf(libB)

    const running = runWithLibrary(pathsA, () =>
      runScan('manual', { enqueueThumbnails: false }),
    )
    // 遍历很快、入库几乎是同步的（元数据在探测阶段已经读进缓存），只有探测段持续得够久；
    // 切在这一段，与扫描 A 并发地操作 B 的数据库。
    await waitFor(() => scanProgressOf(libA.libraryId).message.startsWith('读取实况标识'), 30_000)
    const markerB = runWithLibrary(pathsB, () => {
      getDb()
        .prepare(`INSERT OR REPLACE INTO app_meta (key, value) VALUES ('owner', 'B')`)
        .run()
      return countAssets()
    })
    assert.equal(markerB, 0, 'B 库此时应是空库')
    await running

    const rowsInA = runWithLibrary(pathsA, countAssets)
    const rowsInB = runWithLibrary(pathsB, countAssets)
    assert.equal(rowsInA, total, `扫描应把全部 ${total} 行写进 A 库，实际 ${rowsInA}`)
    assert.equal(rowsInB, 0, `B 库不应出现 A 的任何资产，实际 ${rowsInB} 行`)
  } finally {
    closeDb()
    config.scanLimit = originalScanLimit
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('runWithLibrary：作用域内 getDb() 固定解析到绑定库，不受外层路径切换影响', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'icloud-with-lib-'))
  const libA = makeLib(dir, 'a', 911)
  const libB = makeLib(dir, 'b', 912)
  const pathsA = pathsOf(libA)
  const pathsB = pathsOf(libB)
  const readMarker = (): string => {
    const row = getDb().prepare(`SELECT value FROM app_meta WHERE key = 'marker'`).get() as
      | { value: string }
      | undefined
    return row?.value ?? '(无)'
  }
  try {
    overridePathsForTest(pathsA)
    getDb().prepare(`INSERT OR REPLACE INTO app_meta (key, value) VALUES ('marker', 'A')`).run()
    overridePathsForTest(pathsB)
    getDb().prepare(`INSERT OR REPLACE INTO app_meta (key, value) VALUES ('marker', 'B')`).run()
    assert.equal(readMarker(), 'B', '外层当前路径应已切到 B')

    const inside = await runWithLibrary(pathsA, async () => {
      // 外层测试作用域再切到 B，也不应影响已经绑定的 pathsA 快照
      overridePathsForTest(pathsB)
      assert.equal(libraryPaths(), pathsA, '作用域内 libraryPaths() 应始终是绑定的对象')
      return readMarker()
    })
    assert.equal(inside, 'A', '作用域内的 getDb() 必须继续解析到绑定的 A 库')
    assert.equal(readMarker(), 'B', '作用域结束后回到外层当前路径')
  } finally {
    closeDb()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})