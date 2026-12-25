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
import { resourceProfile } from '../core/resources.js'
import { resourceScheduler } from '../core/resourceScheduler.js'
import { testInLibrary as test, overridePathsForTest } from '../test-utils/libraryScope.js'
import { closeDb, getDb } from '../db/index.js'
import {
  cancelAssetThumbnailWork,
  clearThumbnailQueue,
  disposeThumbnailLedger,
  enqueueAsset,
  getQueueMetrics,
  getThumbnailProgress,
  queueSize,
  runInteractiveThumbnail,
  waitForLibraryThumbnailIdle,
  waitForThumbnailIdle,
  wakeThumbnailQueue,
} from './queue.js'
import { assetRevision, inFlightKey, thumbCachePath } from './thumbnails.js'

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

test('3-6：缩略图进度按数据库统计，切库不串进度', () => {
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
    // A 库：3 条待生成（数据库 pending 即待办，不再需要内存 beginThumbnailBatch）
    useLib(1, dirA)
    const dbA = getDb()
    const insert = dbA.prepare(
      `INSERT INTO assets (file_path, type, filename, taken_at_utc, taken_at_local,
         tz_offset_minutes, tz_source, date_source, date_confidence, date_precision, date_raw)
       VALUES (?, 'photo', ?, '2025-12-31T16:00:00.000Z', '2026-01-01T00:00:00+08:00',
         480, 'dir', 'dir', 'medium', 'second', '2026-01-01T00:00:00+08:00')`,
    )
    for (let i = 1; i <= 3; i++) insert.run(`a${i}.jpg`, `a${i}.jpg`)
    const progressA = getThumbnailProgress()
    assert.equal(progressA.status, 'preparing')
    assert.equal(progressA.pending, 3, 'A 库应有 3 条待生成')

    // 切到 B 库（空库）→ 绝不能读到 A 库的数字
    useLib(2, dirB)
    getDb()
    const progressB = getThumbnailProgress()
    assert.deepEqual(
      progressB,
      { status: 'idle', total: 0, processed: 0, completed: 0, pending: 0, failed: 0 },
      'B 库进度应是空的（从数据库现算）',
    )

    // 切回 A 库 → 数据库里的待办还在
    useLib(1, dirA)
    getDb()
    assert.deepEqual(getThumbnailProgress(), progressA, '切回 A 库应恢复它自己的进度')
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

/* ---------------- ADR-0014：数据库待办 + 懒加载 + 修订/取消保护 ---------------- */

function makePendingLib(id: number, dir: string): LibraryPaths {
  return {
    libraryId: id,
    root: path.join(dir, 'photos'),
    cacheDir: path.join(dir, 'cache'),
    dbPath: path.join(dir, 'cache', 'library.db'),
    cookieDir: '',
  }
}

/** 写一张真实 JPEG 并入库一行（带真实文件签名，供修订校验测试用） */
async function seedRealPendingAsset(
  lib: LibraryPaths,
  relPath = path.join('import', '2026', '01', '01', 'a.jpg'),
): Promise<{ id: number; rev: string; abs: string }> {
  const abs = path.join(lib.root, relPath)
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  await sharp({ create: { width: 32, height: 32, channels: 3, background: '#808080' } })
    .jpeg()
    .toFile(abs)
  const st = fs.statSync(abs)
  const size = st.size
  const mtime = Math.trunc(st.mtimeMs)
  let id = 0
  runWithLibrary(lib, () => {
    const info = getDb()
      .prepare(
        `INSERT INTO assets (file_path, type, filename, taken_at_utc, taken_at_local,
           tz_offset_minutes, tz_source, date_source, date_confidence, date_precision, date_raw,
           file_size, file_mtime)
         VALUES (?, 'photo', 'a.jpg', '2015-02-19T06:12:00.000Z', '2015-02-19T14:12:00+08:00',
           480, 'exif', 'exif', 'high', 'second', '2015-02-19T14:12:00+08:00', ?, ?)`,
      )
      .run(relPath, size, mtime)
    id = Number(info.lastInsertRowid)
  })
  return { id, rev: assetRevision(size, mtime), abs }
}

/** 占满全部总计算预算（交互车道），让随后提交的后台任务只能排队 */
async function occupyAllSlots(lib: LibraryPaths): Promise<() => Promise<void>> {
  const budget = Math.max(1, resourceProfile.thumb.total)
  const release: (() => void)[] = []
  const blockers = runWithLibrary(lib, () =>
    Array.from({ length: budget }, () =>
      runInteractiveThumbnail(
        () =>
          new Promise<void>((resolve) => {
            release.push(resolve)
          }),
      ),
    ),
  )
  const started = Date.now()
  while (getQueueMetrics().running < budget) {
    if (Date.now() - started > 3000) throw new Error('占位任务未在 3s 内占满总预算')
    await new Promise((r) => setTimeout(r, 5))
  }
  return async () => {
    for (const done of release) done()
    await Promise.all(blockers)
    await waitForThumbnailIdle()
  }
}

test('ADR-0014：重启恢复——内存无投影时 wake 从数据库 pending 懒加载并生成', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-restart-'))
  const lib = makePendingLib(301, dir)
  try {
    const { id } = await seedRealPendingAsset(lib)
    runWithLibrary(lib, () => {
      assert.equal(getThumbnailProgress().pending, 1)
      // 模拟服务重启后首次打开库：只有内存队列为空 + 数据库 pending
      wakeThumbnailQueue()
    })
    await waitForThumbnailIdle()
    assert.equal(fs.existsSync(thumbCachePath('grid', id, lib.cacheDir)), true, '重启后应恢复并生成缩略图')
    runWithLibrary(lib, () => {
      const row = getDb().prepare(`SELECT thumb_status FROM assets WHERE id = ?`).get(id) as {
        thumb_status: string
      }
      assert.equal(row.thumb_status, 'done')
      const progress = getThumbnailProgress()
      assert.equal(progress.status, 'done')
      assert.equal(progress.completed, 1)
      assert.equal(progress.pending, 0)
    })
  } finally {
    runWithLibrary(lib, () => clearThumbnailQueue(301))
    disposeThumbnailLedger(301)
    closeDb()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('ADR-0014：懒加载时发现缓存已存在 → 直接补记 done，不重复生成', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-reconcile-'))
  const lib = makePendingLib(302, dir)
  try {
    let id = 0
    runWithLibrary(lib, () => {
      const info = getDb()
        .prepare(
          `INSERT INTO assets (file_path, type, filename, taken_at_utc, taken_at_local,
             tz_offset_minutes, tz_source, date_source, date_confidence, date_precision, date_raw)
           VALUES ('import/a.jpg', 'photo', 'a.jpg', '2015-02-19T06:12:00.000Z', '2015-02-19T14:12:00+08:00',
             480, 'exif', 'exif', 'high', 'second', '2015-02-19T14:12:00+08:00')`,
        )
        .run()
      id = Number(info.lastInsertRowid)
    })
    fs.mkdirSync(path.dirname(thumbCachePath('grid', id, lib.cacheDir)), { recursive: true })
    fs.writeFileSync(thumbCachePath('grid', id, lib.cacheDir), 'cached-webp')
    runWithLibrary(lib, () => wakeThumbnailQueue())
    await waitForThumbnailIdle()
    runWithLibrary(lib, () => {
      const row = getDb().prepare(`SELECT thumb_status, thumb_error FROM assets WHERE id = ?`).get(id) as {
        thumb_status: string
        thumb_error: string | null
      }
      assert.deepEqual([row.thumb_status, row.thumb_error], ['done', null])
      assert.equal(getThumbnailProgress().pending, 0)
    })
  } finally {
    runWithLibrary(lib, () => clearThumbnailQueue(302))
    disposeThumbnailLedger(302)
    closeDb()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('ADR-0014：懒加载只维持有限内存水位，不会把全部待办一次性塞进调度队列', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-watermark-'))
  const lib = makePendingLib(303, dir)
  let releaseAll: (() => Promise<void>) | null = null
  try {
    const total = 40
    runWithLibrary(lib, () => {
      const insert = getDb().prepare(
        `INSERT INTO assets (file_path, type, filename, taken_at_utc, taken_at_local,
           tz_offset_minutes, tz_source, date_source, date_confidence, date_precision, date_raw)
         VALUES (?, 'photo', ?, '2015-02-19T06:12:00.000Z', '2015-02-19T14:12:00+08:00',
           480, 'exif', 'exif', 'high', 'second', '2015-02-19T14:12:00+08:00')`,
      )
      for (let i = 0; i < total; i++) insert.run(`import/${i}.jpg`, `${i}.jpg`)
    })
    // 先用占位任务占满预算，确保后台任务全部停在等待队列里、便于观察水位
    releaseAll = await occupyAllSlots(lib)
    runWithLibrary(lib, () => wakeThumbnailQueue())
    await new Promise((r) => setTimeout(r, 30))
    const waiting = resourceScheduler.snapshot().waiting.thumbnailBackground
    const highWater = Math.max(8, resourceProfile.thumb.backgroundMax * 2)
    assert.ok(waiting > 0, '应至少懒加载出一批后台任务')
    assert.ok(waiting <= highWater, `内存等待水位应受限（实际 ${waiting}，上限 ${highWater}）`)
    assert.ok(waiting < total, '不应把全部待办一次性入队')
    await releaseAll()
    releaseAll = null
    runWithLibrary(lib, () => {
      const progress = getThumbnailProgress()
      assert.equal(progress.pending, 0, '释放后应把懒加载出的待办全部处理完')
      assert.equal(progress.failed, total, '无源文件的测试资产应进入失败态，而不是卡在待办')
    })
  } finally {
    if (releaseAll) await releaseAll()
    runWithLibrary(lib, () => clearThumbnailQueue(303))
    disposeThumbnailLedger(303)
    closeDb()
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      /* Windows 偶发占用 */
    }
  }
})

test('ADR-0014：同一资产重复入队只保留一份生成工作', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-dedup-'))
  const lib = makePendingLib(304, dir)
  try {
    const { id } = await seedRealPendingAsset(lib)
    runWithLibrary(lib, () => {
      enqueueAsset({ id, type: 'photo' }, 'background')
      enqueueAsset({ id, type: 'photo' }, 'background')
      assert.equal(queueSize(), 1, '同库同资产同档位重复入队不得增加第二份工作')
    })
    await waitForThumbnailIdle()
    assert.equal(fs.existsSync(thumbCachePath('grid', id, lib.cacheDir)), true)
  } finally {
    runWithLibrary(lib, () => clearThumbnailQueue(304))
    disposeThumbnailLedger(304)
    closeDb()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('ADR-0014：资产修订变化后，旧修订的排队任务直接跳过且不写坏状态', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-rev-'))
  const lib = makePendingLib(305, dir)
  let releaseAll: (() => Promise<void>) | null = null
  try {
    const { id, rev } = await seedRealPendingAsset(lib)
    releaseAll = await occupyAllSlots(lib)
    runWithLibrary(lib, () => {
      enqueueAsset({ id, type: 'photo' }, 'background', rev)
    })
    // 模拟源文件被覆盖且扫描已更新签名（旧修订任务仍在排队）
    runWithLibrary(lib, () => {
      getDb().prepare(`UPDATE assets SET file_mtime = file_mtime + 1 WHERE id = ?`).run(id)
    })
    await releaseAll()
    releaseAll = null
    assert.equal(
      fs.existsSync(thumbCachePath('grid', id, lib.cacheDir)),
      false,
      '旧修订任务不得用过期签名生成缩略图',
    )
    runWithLibrary(lib, () => {
      const row = getDb().prepare(`SELECT thumb_status FROM assets WHERE id = ?`).get(id) as {
        thumb_status: string
      }
      assert.equal(row.thumb_status, 'pending', '旧修订任务跳过时不得改写当前资产状态')
    })
  } finally {
    if (releaseAll) await releaseAll()
    runWithLibrary(lib, () => clearThumbnailQueue(305))
    disposeThumbnailLedger(305)
    closeDb()
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      /* Windows 偶发占用 */
    }
  }
})

test('ADR-0014：取消单个资产未开始的缩略图任务（删除资产场景）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-cancel-asset-'))
  const lib = makePendingLib(306, dir)
  let releaseAll: (() => Promise<void>) | null = null
  try {
    const { id } = await seedRealPendingAsset(lib)
    releaseAll = await occupyAllSlots(lib)
    runWithLibrary(lib, () => {
      enqueueAsset({ id, type: 'photo' }, 'background')
      cancelAssetThumbnailWork(id)
    })
    await releaseAll()
    releaseAll = null
    assert.equal(fs.existsSync(thumbCachePath('grid', id, lib.cacheDir)), false)
    runWithLibrary(lib, () => {
      const row = getDb().prepare(`SELECT thumb_status FROM assets WHERE id = ?`).get(id) as {
        thumb_status: string
      }
      assert.equal(row.thumb_status, 'pending')
    })
  } finally {
    if (releaseAll) await releaseAll()
    runWithLibrary(lib, () => clearThumbnailQueue(306))
    disposeThumbnailLedger(306)
    closeDb()
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      /* Windows 偶发占用 */
    }
  }
})

test('ADR-0014：视口请求把尚未开始的后台任务提升为交互优先级，不重复生成', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-promote-'))
  const lib = makePendingLib(307, dir)
  let releaseAll: (() => Promise<void>) | null = null
  try {
    const { id } = await seedRealPendingAsset(lib)
    releaseAll = await occupyAllSlots(lib)
    runWithLibrary(lib, () => {
      enqueueAsset({ id, type: 'photo' }, 'background')
      // 模拟视口请求/手动重试：同资产以 user 优先级入队 → 旧后台项未开始，应被提升替换
      enqueueAsset({ id, type: 'photo' }, 'user')
    })
    const snap = resourceScheduler.snapshot()
    assert.equal(snap.waiting.interactive, 1, '应出现一个交互优先级的等待任务')
    await releaseAll()
    releaseAll = null
    assert.equal(fs.existsSync(thumbCachePath('grid', id, lib.cacheDir)), true)
  } finally {
    if (releaseAll) await releaseAll()
    runWithLibrary(lib, () => clearThumbnailQueue(307))
    disposeThumbnailLedger(307)
    closeDb()
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      /* Windows 偶发占用 */
    }
  }
})
