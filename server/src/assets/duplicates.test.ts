/**
 * 重复检测单测（3.5-15）
 *
 * 用真实 SQLite（`:memory:` + 真实迁移）而不是拼字符串断言 SQL：这两条判据全靠
 * SQL 的 join 语义，"看起来对"的 SQL 在真库里未必对（NULL 比较、source 派生、
 * 索引建没建）。用例覆盖的都是会直接导致「少看一张照片 / 多一条重复」的分支。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { bumpDataVersion } from '../db/dataVersion.js'
import { clearMarksPointingTo, getDuplicateReviewRevision } from '../db/duplicateMarks.js'
import { initializeLibraryDb } from '../db/libraryMigrations.js'
import {
  DuplicateMarkError,
  clearDuplicateReviewCache,
  findSuspectedDuplicates,
  ignoreDuplicate,
  listIgnoredDuplicates,
  listResolvedDuplicates,
  markDuplicate,
  reviewDuplicates,
  reviewDuplicatesCached,
  unignoreDuplicate,
  unmarkDuplicate,
} from './duplicates.js'

function libraryDb(): Database.Database {
  const db = new Database(':memory:')
  initializeLibraryDb(db)
  return db
}

interface Row {
  /** 不传则自增（用例里多数不关心 id，需要引用时才显式给） */
  id?: number
  path: string
  filename: string
  dateTaken: string
  source: 'icloud' | 'import'
  type?: 'photo' | 'video' | 'live'
  cid?: string | null
  size?: number | null
}

let nextId = 1

function insert(db: Database.Database, row: Row): number {
  const id = row.id ?? nextId++
  const dateLocal = row.dateTaken
  const dateUtc = new Date(dateLocal).toISOString()
  db.prepare(
    `INSERT INTO assets (id, file_path, type, filename, source, taken_at_utc, taken_at_local,
       tz_offset_minutes, tz_source, date_source, date_confidence, date_precision, date_raw,
       content_identifier, file_size)
     VALUES (?, ?, ?, ?, ?, ?, ?, 480, 'exif', 'exif', 'high', 'second', ?, ?, ?)`,
  ).run(
    id,
    `${row.source}/${row.path}`,
    row.type ?? 'photo',
    row.filename,
    row.source,
    dateUtc,
    dateLocal,
    dateLocal,
    row.cid ?? null,
    row.size ?? 1024,
  )
  return id
}

const T = '2025-02-17T10:00:00+08:00'

test('实况照片：content_identifier 相同即命中，文件名/时间不同也算（UUID 优先）', () => {
  const db = libraryDb()
  try {
    const cloud = insert(db, {
      path: '2025/02/17/IMG_A.HEIC',
      filename: 'IMG_A.HEIC',
      dateTaken: T,
      source: 'icloud',
      type: 'live',
      cid: 'UUID-1',
    })
    const imported = insert(db, {
      path: '2025/02/17/改名后的副本.HEIC',
      filename: '改名后的副本.HEIC',
      dateTaken: '2024-01-01T00:00:00+08:00',
      source: 'import',
      type: 'live',
      cid: 'UUID-1',
    })

    const items = findSuspectedDuplicates(db)
    assert.equal(items.length, 1)
    assert.equal(items[0].dupId, imported)
    assert.equal(items[0].keepId, cloud)
    assert.equal(items[0].match, 'cid', 'UUID 命中时不应退化成文件名档')
  } finally {
    db.close()
  }
})

test('普通照片：文件名 + 拍摄时间相同即命中，判据标 filename-date', () => {
  const db = libraryDb()
  try {
    const cloud = insert(db, {
      path: '2025/02/17/IMG_1.HEIC',
      filename: 'IMG_1.HEIC',
      dateTaken: T,
      source: 'icloud',
    })
    const imported = insert(db, {
      path: '2025/02/17/IMG_1.HEIC',
      filename: 'IMG_1.HEIC',
      dateTaken: T,
      source: 'import',
    })
    const items = findSuspectedDuplicates(db)
    assert.deepEqual(
      items.map((i) => [i.dupId, i.keepId, i.match]),
      [[imported, cloud, 'filename-date']],
    )
  } finally {
    db.close()
  }
})

test('文件名相同但拍摄时间不同 → 不算重复（宁可漏判）', () => {
  const db = libraryDb()
  try {
    insert(db, { path: 'a/IMG_2.HEIC', filename: 'IMG_2.HEIC', dateTaken: T, source: 'icloud' })
    insert(db, {
      path: 'b/IMG_2.HEIC',
      filename: 'IMG_2.HEIC',
      dateTaken: '2025-02-18T10:00:00+08:00',
      source: 'import',
    })
    assert.deepEqual(findSuspectedDuplicates(db), [])
  } finally {
    db.close()
  }
})

test('同一侧不比对：import↔import 与 icloud↔icloud 都不列', () => {
  const db = libraryDb()
  try {
    insert(db, { path: 'a/IMG_3.HEIC', filename: 'IMG_3.HEIC', dateTaken: T, source: 'import' })
    insert(db, { path: 'b/IMG_3.HEIC', filename: 'IMG_3.HEIC', dateTaken: T, source: 'import' })
    insert(db, { path: 'a/IMG_4.HEIC', filename: 'IMG_4.HEIC', dateTaken: T, source: 'icloud' })
    insert(db, { path: 'b/IMG_4.HEIC', filename: 'IMG_4.HEIC', dateTaken: T, source: 'icloud' })
    assert.deepEqual(findSuspectedDuplicates(db), [])
  } finally {
    db.close()
  }
})

test('实况与普通照片混名：只有实况走 UUID 档，普通照片走文件名档，两者互不干扰', () => {
  const db = libraryDb()
  try {
    // 同名的实况（两侧 UUID 不同）与普通照片（两侧同名同时间）
    const liveCloud = insert(db, {
      path: 'x/L.HEIC',
      filename: 'L.HEIC',
      dateTaken: T,
      source: 'icloud',
      type: 'live',
      cid: 'UUID-L',
    })
    const liveImport = insert(db, {
      path: 'y/L.HEIC',
      filename: 'L.HEIC',
      dateTaken: T,
      source: 'import',
      type: 'live',
      cid: 'UUID-L',
    })
    const photoCloud = insert(db, { path: 'x/P.HEIC', filename: 'P.HEIC', dateTaken: T, source: 'icloud' })
    const photoImport = insert(db, { path: 'y/P.HEIC', filename: 'P.HEIC', dateTaken: T, source: 'import' })

    const items = findSuspectedDuplicates(db)
    const byDup = new Map(items.map((i) => [i.dupId, i]))
    assert.equal(byDup.get(liveImport)?.match, 'cid')
    assert.equal(byDup.get(liveImport)?.keepId, liveCloud)
    assert.equal(byDup.get(photoImport)?.match, 'filename-date')
    assert.equal(byDup.get(photoImport)?.keepId, photoCloud)
  } finally {
    db.close()
  }
})

test('标记后从待确认移到已确认，撤销后回到待确认', () => {
  const db = libraryDb()
  try {
    const keep = insert(db, { path: 'a/IMG_5.HEIC', filename: 'IMG_5.HEIC', dateTaken: T, source: 'icloud' })
    const dup = insert(db, { path: 'b/IMG_5.HEIC', filename: 'IMG_5.HEIC', dateTaken: T, source: 'import' })

    markDuplicate(db, dup, keep)

    const after = reviewDuplicates(db)
    assert.deepEqual(after.items, [], '已确认的不该再出现在待确认里')
    assert.equal(after.resolved.length, 1)
    assert.equal(after.resolved[0].dupId, dup)
    assert.equal(after.resolved[0].match, 'filename-date', '已确认项的判据可按两侧字段回推')

    assert.equal(unmarkDuplicate(db, dup), true)
    assert.equal(findSuspectedDuplicates(db).length, 1, '撤销后应重新出现在待确认里')
    assert.equal(unmarkDuplicate(db, 9999), false, '不存在的 id 返回 false，不抛错')
  } finally {
    db.close()
  }
})

test('标记校验：自标 / 不存在 / 链式一律拒绝', () => {
  const db = libraryDb()
  try {
    const a = insert(db, { path: 'a/A.HEIC', filename: 'A.HEIC', dateTaken: T, source: 'icloud' })
    const b = insert(db, { path: 'b/A.HEIC', filename: 'A.HEIC', dateTaken: T, source: 'import' })
    const c = insert(db, { path: 'c/A.HEIC', filename: 'A.HEIC', dateTaken: T, source: 'import' })

    assert.throws(
      () => markDuplicate(db, b, b),
      (e: unknown) => e instanceof DuplicateMarkError && e.code === 'BAD_TARGET',
    )
    assert.throws(
      () => markDuplicate(db, 9999, a),
      (e: unknown) => e instanceof DuplicateMarkError && e.code === 'NOT_FOUND',
    )
    assert.throws(
      () => markDuplicate(db, b, 8888),
      (e: unknown) => e instanceof DuplicateMarkError && e.code === 'NOT_FOUND',
    )

    markDuplicate(db, b, a)
    // b 已是「重复」，不能再让 c 指向 b —— 那会让「隐藏」需要递归解释
    assert.throws(
      () => markDuplicate(db, c, b),
      (e: unknown) => e instanceof DuplicateMarkError && e.code === 'CHAIN',
    )
  } finally {
    db.close()
  }
})

test('反向标记也允许：用户可以选择保留导入那份、隐藏云端那份', () => {
  const db = libraryDb()
  try {
    const cloud = insert(db, { path: 'a/IMG_6.HEIC', filename: 'IMG_6.HEIC', dateTaken: T, source: 'icloud' })
    const imported = insert(db, {
      path: 'b/IMG_6.HEIC',
      filename: 'IMG_6.HEIC',
      dateTaken: T,
      source: 'import',
    })

    markDuplicate(db, cloud, imported)

    const resolved = listResolvedDuplicates(db)
    assert.equal(resolved.length, 1)
    assert.equal(resolved[0].dupId, cloud)
    assert.equal(resolved[0].keepId, imported)
  } finally {
    db.close()
  }
})

test('删除保留项时清掉指向它的标记（避免 dup_of 悬空）', () => {
  const db = libraryDb()
  try {
    const keep = insert(db, { path: 'a/IMG_7.HEIC', filename: 'IMG_7.HEIC', dateTaken: T, source: 'icloud' })
    const dup1 = insert(db, { path: 'b/IMG_7.HEIC', filename: 'IMG_7.HEIC', dateTaken: T, source: 'import' })
    const dup2 = insert(db, { path: 'c/IMG_7.HEIC', filename: 'IMG_7.HEIC', dateTaken: T, source: 'import' })
    markDuplicate(db, dup1, keep)
    markDuplicate(db, dup2, keep)

    assert.equal(clearMarksPointingTo(db, [keep]), 2)
    const rows = db.prepare(`SELECT id, dup_of FROM assets WHERE id IN (?, ?)`).all(dup1, dup2) as {
      id: number
      dup_of: number | null
    }[]
    for (const row of rows) assert.equal(row.dup_of, null)
    assert.equal(listResolvedDuplicates(db).length, 0)
    assert.equal(clearMarksPointingTo(db, []), 0, '空列表不应拼出 `IN ()` 语法错')
  } finally {
    db.close()
  }
})

test('「不是重复」：从待确认移到已忽略，重新检查可恢复', () => {
  const db = libraryDb()
  try {
    const cloud = insert(db, { path: 'a/IMG_8.HEIC', filename: 'IMG_8.HEIC', dateTaken: T, source: 'icloud' })
    const imported = insert(db, {
      path: 'b/IMG_8.HEIC',
      filename: 'IMG_8.HEIC',
      dateTaken: T,
      source: 'import',
    })

    ignoreDuplicate(db, imported)

    const review = reviewDuplicates(db)
    assert.deepEqual(review.items, [], '已判断过的不该再列出（否则每次打开设置页都提示一遍）')
    assert.deepEqual(review.resolved, [], '忽略不是「确认重复」，不能进已确认区')
    assert.equal(review.ignored.length, 1)
    assert.equal(review.ignored[0].dupId, imported)
    assert.equal(review.ignored[0].keepId, cloud)
    assert.equal(review.ignored[0].match, 'filename-date')

    assert.equal(unignoreDuplicate(db, imported), true)
    assert.equal(findSuspectedDuplicates(db).length, 1, '重新检查后回到待确认')
    assert.deepEqual(listIgnoredDuplicates(db), [])
    assert.equal(unignoreDuplicate(db, 9999), false)
  } finally {
    db.close()
  }
})

test('「不是重复」不影响已经确认的重复标记（两列互不干扰）', () => {
  const db = libraryDb()
  try {
    const cloud = insert(db, { path: 'a/IMG_9.HEIC', filename: 'IMG_9.HEIC', dateTaken: T, source: 'icloud' })
    const imported = insert(db, {
      path: 'b/IMG_9.HEIC',
      filename: 'IMG_9.HEIC',
      dateTaken: T,
      source: 'import',
    })

    markDuplicate(db, imported, cloud)
    ignoreDuplicate(db, imported)

    const review = reviewDuplicates(db)
    assert.equal(review.resolved.length, 1, 'dup_of 仍然是那条保留项')
    assert.equal(review.resolved[0].keepId, cloud)
    // 已确认的行也已 dup_ignored，但它不在待确认里，所以两边都不该重复出现
    assert.deepEqual(review.items, [])
  } finally {
    db.close()
  }
})

test('忽略不存在的资产 → NOT_FOUND', () => {
  const db = libraryDb()
  try {
    assert.throws(
      () => ignoreDuplicate(db, 4242),
      (e: unknown) => e instanceof DuplicateMarkError && e.code === 'NOT_FOUND',
    )
  } finally {
    db.close()
  }
})

test('重复评审缓存：版本未变复用同一份结果，重复标记/数据版本变化都会失效', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dup-cache-'))
  const dbPath = path.join(dir, 'library.db')
  const db = new Database(dbPath)
  try {
    initializeLibraryDb(db)
    const cloud = insert(db, {
      path: 'a/IMG_CACHE.HEIC',
      filename: 'IMG_CACHE.HEIC',
      dateTaken: T,
      source: 'icloud',
    })
    const imported = insert(db, {
      path: 'b/IMG_CACHE.HEIC',
      filename: 'IMG_CACHE.HEIC',
      dateTaken: T,
      source: 'import',
    })

    const first = reviewDuplicatesCached(db)
    assert.equal(first.items.length, 1)
    assert.equal(reviewDuplicatesCached(db), first, '数据版本与重复标记版本都没变 → 直接命中缓存')

    markDuplicate(db, imported, cloud)
    assert.equal(getDuplicateReviewRevision(db), 1, '确认重复会推进重复标记版本')
    const second = reviewDuplicatesCached(db)
    assert.notEqual(second, first)
    assert.equal(second.items.length, 0)
    assert.equal(second.resolved.length, 1)

    // 只变数据版本（例如扫描入库）也必须失效
    bumpDataVersion(db)
    const third = reviewDuplicatesCached(db)
    assert.notEqual(third, second)

    clearDuplicateReviewCache(dbPath)
    assert.notEqual(reviewDuplicatesCached(db), third, '显式清缓存后重新计算')
  } finally {
    db.close()
    clearDuplicateReviewCache(dbPath)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('重复评审缓存：内存库跳过缓存（避免测试/临时库互相命中）', () => {
  const db = libraryDb()
  try {
    insert(db, { path: 'a/IMG_M.HEIC', filename: 'IMG_M.HEIC', dateTaken: T, source: 'icloud' })
    insert(db, { path: 'b/IMG_M.HEIC', filename: 'IMG_M.HEIC', dateTaken: T, source: 'import' })
    const a = reviewDuplicatesCached(db)
    const b = reviewDuplicatesCached(db)
    assert.notEqual(a, b)
    assert.equal(a.items.length, 1)
  } finally {
    db.close()
  }
})
