/**
 * 缩略图队列的两个不变量（2026-10-28，审查第二批 R-06 / R-07）
 *
 * R-06：切库时不得让排队任务的 Promise 悬挂。
 *   历史实现调用 p-queue 的 clear()，其源码是 `#queue = new Queue()`——
 *   直接把待办队列换掉，排队任务的 Promise 既不 resolve 也不 reject，
 *   `await` 它们的 /api/thumb 请求会永远挂着（浏览器同域 6 个连接很快被占死）。
 *   现改为「世代令牌」：任务照常留在队列里，轮到时发现世代不符就立即返回 null。
 *
 * R-07：in-flight 去重键必须带库标识。
 *   资产 id 是每个库各自从 1 自增的，lib1 的 id=42 与 lib6 的 id=42 是两张不同的照片；
 *   键里若不区分库，切库后会复用旧库在途的 Promise，拿回旧库的缩略图路径（照片墙串图）。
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
import {
  beginThumbnailBatch,
  clearThumbnailQueue,
  enqueueAsset,
  getQueueMetrics,
  getThumbnailProgress,
  queueSize,
  runInteractiveThumbnail,
  waitForLibraryThumbnailIdle,
  waitForThumbnailIdle,
} from './queue.js'
import { inFlightKey } from './thumbnails.js'

test('R-06：换代后排队中的任务立即结束，Promise 不悬挂', async () => {
  // 占满全部并发槽位（槽位数 = config.thumbConcurrency，默认 8）
  const budget = Math.max(1, config.thumbConcurrency)
  const release: (() => void)[] = []
  const blockers = Array.from({ length: budget }, () =>
    runInteractiveThumbnail(() => new Promise<void>((resolve) => release.push(resolve))),
  )
  // 等占位任务真正开始执行（scheduler.submit → 微任务队列）
  await new Promise((resolve) => setTimeout(resolve, 20))

  // 槽位已满 → 这个任务只能排队
  let taskBodyRan = false
  const queued = runInteractiveThumbnail(async () => {
    taskBodyRan = true
    return 'should-not-run'
  })
  await new Promise((resolve) => setTimeout(resolve, 20))

  // 模拟切库：世代 +1
  clearThumbnailQueue()
  // 释放占位任务，让队列前进到那个排队任务
  for (const done of release) done()

  // 关键断言：它必须很快结束（而不是永久 pending）
  const result = await Promise.race([
    queued,
    new Promise((resolve) => setTimeout(() => resolve('TIMEOUT'), 500)),
  ])
  assert.equal(result, null, '换代后的排队任务应空转返回 null')
  assert.notEqual(result, 'TIMEOUT', '排队任务的 Promise 不得悬挂')
  assert.equal(taskBodyRan, false, '换代后不应真正执行任务体（避免用旧 id 查新库）')

  await Promise.all(blockers)
})

test('3-6：缩略图账本按库分片，切库不串进度', () => {
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-ledger-a-'))
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-ledger-b-'))
  const original = { ...libraryPaths() }
  const useLib = (libraryId: number, dir: string): void => {
    closeDb()
    overridePathsForTest({
      libraryId,
      root: path.join(dir, 'photos'),
      cacheDir: path.join(dir, 'cache'),
      dbPath: path.join(dir, 'library.db'),
    })
  }
  try {
    // A 库：3 条待生成
    useLib(1, dirA)
    const dbA = getDb()
    const insert = dbA.prepare(
      `INSERT INTO assets (file_path, type, filename, taken_at_utc, taken_at_local,
         tz_offset_minutes, tz_source, date_source, date_confidence, date_precision, date_raw)
       VALUES (?, 'photo', ?, '2025-12-31T16:00:00.000Z', '2026-01-01T00:00:00+08:00',
         480, 'dir', 'dir', 'medium', 'second', '2026-01-01T00:00:00+08:00')`,
    )
    for (let i = 1; i <= 3; i++) insert.run(`a${i}.jpg`, `a${i}.jpg`)
    beginThumbnailBatch()
    const progressA = getThumbnailProgress()
    assert.equal(progressA.status, 'preparing')
    assert.equal(progressA.pending, 3, 'A 库应有 3 条待生成')

    // 切到 B 库（空库，从没跑过批次）→ 绝不能读到 A 库的数字
    useLib(2, dirB)
    getDb()
    const progressB = getThumbnailProgress()
    assert.deepEqual(
      progressB,
      { status: 'idle', total: 0, processed: 0, completed: 0, pending: 0, failed: 0 },
      'B 库账本应是空的',
    )

    // 切回 A 库 → 原来的进度还在（分片是「各记各的」，不是「切库就清空」）
    useLib(1, dirA)
    getDb()
    assert.deepEqual(getThumbnailProgress(), progressA, '切回 A 库应恢复它自己的账本')
  } finally {
    closeDb()
    overridePathsForTest(original)
    fs.rmSync(dirA, { recursive: true, force: true })
    fs.rmSync(dirB, { recursive: true, force: true })
  }
})

test('3-6：库存量预算仍全局（分片的只是计数，不另开队列）', () => {
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-budget-a-'))
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-budget-b-'))
  const original = { ...libraryPaths() }
  try {
    overridePathsForTest({
      libraryId: 11,
      root: path.join(dirA, 'p'),
      cacheDir: path.join(dirA, 'c'),
      dbPath: path.join(dirA, 'library.db'),
    })
    closeDb()
    getDb()
    const before = queueSize()
    overridePathsForTest({
      libraryId: 12,
      root: path.join(dirB, 'p'),
      cacheDir: path.join(dirB, 'c'),
      dbPath: path.join(dirB, 'library.db'),
    })
    closeDb()
    getDb()
    // 同一台机器同一份并发预算：换库不换队列，积压数接着数
    assert.equal(queueSize(), before, '队列是全局的，切库不应重置积压计数之外的东西')
  } finally {
    closeDb()
    overridePathsForTest(original)
    fs.rmSync(dirA, { recursive: true, force: true })
    fs.rmSync(dirB, { recursive: true, force: true })
  }
})

test('P0：clearThumbnailQueue 真正取消排队中的后台缩略图任务，任务体不再执行', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-cancel-bg-'))
  const root = path.join(dir, 'photos')
  const cacheDir = path.join(dir, 'cache')
  const relPath = path.join('import', '2026', '01', '01', 'a.jpg')
  fs.mkdirSync(path.join(root, 'import', '2026', '01', '01'), { recursive: true })
  fs.mkdirSync(cacheDir, { recursive: true })
  await sharp({ create: { width: 32, height: 32, channels: 3, background: '#808080' } })
    .jpeg()
    .toFile(path.join(root, relPath))

  const paths: LibraryPaths = {
    libraryId: 101,
    root,
    cacheDir,
    dbPath: path.join(cacheDir, 'library.db'),
    cookieDir: '',
  }

  let assetId = 0
  try {
    runWithLibrary(paths, () => {
      const db = getDb()
      const info = db
        .prepare(
          `INSERT INTO assets (file_path, type, filename, taken_at_utc, taken_at_local,
             tz_offset_minutes, tz_source, date_source, date_confidence, date_precision, date_raw)
           VALUES (?, 'photo', ?, '2015-02-19T06:12:00.000Z', '2015-02-19T14:12:00+08:00',
             480, 'exif', 'exif', 'high', 'second', '2015-02-19T14:12:00+08:00')`,
        )
        .run(relPath, 'a.jpg')
      assetId = Number(info.lastInsertRowid)
    })

    // 占满全部缩略图执行槽位，让待测资产任务只能排队在 scheduler 里
    const totalSlots = Math.max(1, config.thumbConcurrency)
    const blockerLib: LibraryPaths = {
      libraryId: 999,
      root: path.join(dir, 'blocker-root'),
      cacheDir: path.join(dir, 'blocker-cache'),
      dbPath: path.join(dir, 'blocker.db'),
      cookieDir: '',
    }
    const releases: Array<() => void> = []
    const blockers = Array.from({ length: totalSlots }, () =>
      runWithLibrary(blockerLib, () =>
        runInteractiveThumbnail(
          () =>
            new Promise<void>((resolve) => {
              releases.push(resolve)
            }),
        ),
      ),
    )
    const waitStarted = Date.now()
    while (getQueueMetrics().running < totalSlots) {
      if (Date.now() - waitStarted > 3000) throw new Error('占位缩略图任务未在 3s 内占满槽位')
      await new Promise((r) => setTimeout(r, 5))
    }

    runWithLibrary(paths, () => enqueueAsset({ id: assetId, type: 'photo' }, 'background'))
    await new Promise((r) => setTimeout(r, 20))

    // 模拟删库：取消目标库排队任务，然后释放占位任务让调度器继续派发
    clearThumbnailQueue(paths.libraryId)
    for (const release of releases) release()
    await Promise.all(blockers)
    await waitForThumbnailIdle()
    await new Promise((r) => setTimeout(r, 20))

    const thumbsDir = path.join(cacheDir, 'thumbs', 'grid')
    const generated = fs.existsSync(thumbsDir) ? fs.readdirSync(thumbsDir) : []
    assert.deepEqual(generated, [], '已取消的排队任务不应再生成缩略图文件')
    runWithLibrary(paths, () => {
      const row = getDb().prepare('SELECT thumb_status FROM assets WHERE id = ?').get(assetId) as {
        thumb_status: string
      }
      assert.notEqual(row.thumb_status, 'done', '已取消的排队任务不应把缩略图标记为 done')
    })
  } finally {
    clearThumbnailQueue(101)
    clearThumbnailQueue(999)
    closeDb()
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      // Windows 偶发占用
    }
  }
})

test('P0：waitForLibraryThumbnailIdle 只等目标库在途缩略图，不被其他库拖住', async () => {
  const makeLib = (id: number, dir: string): LibraryPaths => ({
    libraryId: id,
    root: path.join(dir, `root-${id}`),
    cacheDir: path.join(dir, `cache-${id}`),
    dbPath: path.join(dir, `lib-${id}.db`),
    cookieDir: '',
  })
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-drain-lib-'))
  const libA = makeLib(201, dir)
  const libB = makeLib(202, dir)
  let releaseA: () => void = () => {}
  let markStarted: () => void = () => {}
  const started = new Promise<void>((resolve) => {
    markStarted = resolve
  })
  try {
    const taskA = runWithLibrary(libA, () =>
      runInteractiveThumbnail(async () => {
        markStarted()
        await new Promise<void>((resolve) => {
          releaseA = resolve
        })
      }),
    )
    await started

    // 目标库没有在途任务 → 立即完成（不被 libA 正在跑的任务拖住）
    const idleB = await Promise.race([
      waitForLibraryThumbnailIdle(libB.libraryId).then(() => 'idle'),
      new Promise((resolve) => setTimeout(() => resolve('timeout'), 200)),
    ])
    assert.equal(idleB, 'idle', '没有在途任务的库应立即视为空闲')

    // 目标库有在途任务 → 必须等它真正结束才 resolve
    let drained = false
    const drainA = waitForLibraryThumbnailIdle(libA.libraryId).then(() => {
      drained = true
    })
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(drained, false, '在途缩略图未结束前不能被判定为空闲')
    releaseA()
    await taskA
    await drainA
    assert.equal(drained, true, '在途缩略图结束后等待应 resolve')
  } finally {
    clearThumbnailQueue(201)
    clearThumbnailQueue(202)
    await waitForThumbnailIdle()
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      // Windows 偶发占用
    }
  }
})

test('R-07：in-flight 键带库标识，不同库的同 id 不共键', () => {
  const a = inFlightKey(42, 'grid', '/tmp/lib1/library.db')
  const b = inFlightKey(42, 'grid', '/tmp/lib6/library.db')
  assert.notEqual(a, b, '两个库的 id=42 是不同照片，键必须不同')
  // 同库同 id 同档位 → 必须相同（否则去重失效，同一资产会被并发生成两次）
  assert.equal(a, inFlightKey(42, 'grid', '/tmp/lib1/library.db'))
  // 同库同 id 不同档位 → 也必须不同（grid / detail 是两档缓存）
  assert.notEqual(a, inFlightKey(42, 'detail', '/tmp/lib1/library.db'))
})
