import test from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { initializeLibraryDb } from '../db/libraryMigrations.js'
import {
  SCAN_MANIFEST_KEY,
  deleteManifestPaths,
  diffManifest,
  hasManifestChanges,
  manifestKey,
  markManifestIncomplete,
  moveManifestEntry,
  readManifestHeader,
  readMediaManifest,
  saveMediaManifest,
  unchangedKeysOf,
  validateManifest,
  type ManifestHeader,
} from './manifest.js'
import type { RawFile } from './types.js'

function memoryDb(): Database.Database {
  const db = new Database(':memory:')
  initializeLibraryDb(db)
  return db
}

function raw(relPath: string, size = 100, mtimeMs = 1000, kind: 'image' | 'video' = 'image'): RawFile {
  return {
    relPath,
    absPath: `C:\\lib\\${relPath}`,
    fileName: relPath.split(/[\\/]/).pop() ?? relPath,
    kind,
    size,
    mtimeMs,
  }
}

function insertAsset(db: Database.Database, filePath: string, liveVideo: string | null = null): number {
  const r = db
    .prepare(
      `INSERT INTO assets (file_path, type, filename, taken_at_utc, taken_at_local,
         tz_offset_minutes, tz_source, date_source, date_confidence, date_precision,
         source, live_video, live_video_cid, file_size, file_mtime)
       VALUES (?, 'photo', 'a.jpg', '2025-12-31T16:00:00.000Z', '2026-01-01T00:00:00+08:00',
         480, 'exif', 'exif', 'high', 'second', 'icloud', ?, ?, 100, 1000)`,
    )
    .run(filePath, liveVideo, liveVideo ? 'cid-1' : null)
  return Number(r.lastInsertRowid)
}

test('manifest：路径归一化，反斜杠与正斜杠视为同一个文件', () => {
  assert.equal(manifestKey('icloud\\2026\\a.jpg'), 'icloud/2026/a.jpg')
  assert.equal(manifestKey('icloud/2026/a.jpg'), 'icloud/2026/a.jpg')
})

test('manifest：diffManifest 区分新增、变化、删除；无变化时 hasManifestChanges 为 false', () => {
  const db = memoryDb()
  try {
    const files = [raw('icloud\\2026\\a.jpg', 100, 1000), raw('icloud\\2026\\b.mov', 200, 2000, 'video')]
    saveMediaManifest(db, files)
    const entries = readMediaManifest(db)
    assert.equal(entries.size, 2)
    assert.ok(entries.has('icloud/2026/a.jpg'))

    const same = diffManifest(files, entries)
    assert.deepEqual(same, { added: [], changed: [], deleted: [] })
    assert.equal(hasManifestChanges(same), false)
    assert.equal(unchangedKeysOf(files, same).size, 2)

    const changed = [
      raw('icloud\\2026\\a.jpg', 101, 1000), // size 变化
      raw('icloud\\2026\\b.mov', 200, 2001, 'video'), // mtime 变化
      raw('icloud\\2026\\c.jpg', 50, 500),
    ]
    const diff = diffManifest(changed, entries)
    assert.deepEqual(diff.added, ['icloud/2026/c.jpg'])
    assert.deepEqual(diff.changed.sort(), ['icloud/2026/a.jpg', 'icloud/2026/b.mov'])
    assert.deepEqual(diff.deleted, [])
    assert.equal(hasManifestChanges(diff), true)

    const removed = [raw('icloud\\2026\\a.jpg', 100, 1000)]
    const diff2 = diffManifest(removed, entries)
    assert.deepEqual(diff2.deleted, ['icloud/2026/b.mov'])
  } finally {
    db.close()
  }
})

test('manifest：validateManifest 校验头信息、遍历完整性、截断与资产覆盖关系', () => {
  const db = memoryDb()
  try {
    const input = { traversalComplete: true, statFailedCount: 0, scanLimit: 0 }
    assert.equal(validateManifest(db, input).ok, false, '没有清单头信息时不可信任')

    insertAsset(db, 'icloud\\2026\\a.jpg', 'icloud\\2026\\a.mov')
    insertAsset(db, 'icloud\\2026\\b.jpg')
    saveMediaManifest(db, [
      raw('icloud\\2026\\a.jpg'),
      raw('icloud\\2026\\a.mov', 100, 1000, 'video'),
      raw('icloud\\2026\\b.jpg'),
    ])
    assert.equal(validateManifest(db, input).ok, true, '清单与资产覆盖一致时可信任')

    assert.equal(validateManifest(db, { ...input, scanLimit: 1 }).ok, false)
    assert.equal(validateManifest(db, { ...input, traversalComplete: false }).ok, false)
    assert.equal(validateManifest(db, { ...input, statFailedCount: 1 }).ok, false)

    // 清单少一个主文件
    db.prepare(`DELETE FROM media_manifest WHERE rel_path = ?`).run('icloud/2026/b.jpg')
    assert.match(validateManifest(db, input).reason ?? '', /主文件不在清单/)
    // 补回主文件、删掉实况伴生视频
    saveMediaManifest(db, [raw('icloud\\2026\\a.jpg'), raw('icloud\\2026\\b.jpg')])
    assert.match(validateManifest(db, input).reason ?? '', /实况伴生视频不在清单/)

    // 清单里多出一个未被资产引用的文件
    saveMediaManifest(db, [
      raw('icloud\\2026\\a.jpg'),
      raw('icloud\\2026\\a.mov', 100, 1000, 'video'),
      raw('icloud\\2026\\b.jpg'),
      raw('icloud\\2026\\orphan.jpg'),
    ])
    assert.match(validateManifest(db, input).reason ?? '', /未被任何资产引用/)

    // 资产缺少签名
    saveMediaManifest(db, [
      raw('icloud\\2026\\a.jpg'),
      raw('icloud\\2026\\a.mov', 100, 1000, 'video'),
      raw('icloud\\2026\\b.jpg'),
    ])
    assert.equal(validateManifest(db, input).ok, true)
    db.prepare(`UPDATE assets SET file_mtime = NULL WHERE file_path = ?`).run('icloud\\2026\\b.jpg')
    assert.match(validateManifest(db, input).reason ?? '', /缺少文件签名/)

    // 头信息 complete=false
    db.prepare(`UPDATE assets SET file_mtime = 1000 WHERE file_path = ?`).run('icloud\\2026\\b.jpg')
    markManifestIncomplete(db)
    assert.equal(readManifestHeader(db)?.complete, false)
    assert.equal(validateManifest(db, input).ok, false)
  } finally {
    db.close()
  }
})

test('manifest：头信息版本不符时当作无效，不抛异常', () => {
  const db = memoryDb()
  try {
    const header: ManifestHeader = { v: 1, complete: true, savedAt: 1 }
    db.prepare(`INSERT INTO app_meta (key, value) VALUES (?, ?)`).run(
      SCAN_MANIFEST_KEY,
      JSON.stringify(header),
    )
    assert.equal(readManifestHeader(db), null)
    assert.equal(
      validateManifest(db, { traversalComplete: true, statFailedCount: 0, scanLimit: 0 }).ok,
      false,
    )
    db.prepare(`UPDATE app_meta SET value = ? WHERE key = ?`).run('not-json', SCAN_MANIFEST_KEY)
    assert.equal(readManifestHeader(db), null)
  } finally {
    db.close()
  }
})

test('manifest：删除资产路径与迁移改名会同步维护清单', () => {
  const db = memoryDb()
  try {
    insertAsset(db, 'icloud\\2026\\a.jpg', 'icloud\\2026\\a.mov')
    saveMediaManifest(db, [raw('icloud\\2026\\a.jpg'), raw('icloud\\2026\\a.mov', 100, 1000, 'video')])
    deleteManifestPaths(db, ['icloud\\2026\\a.jpg', 'icloud/2026/a.mov', null])
    assert.equal(readMediaManifest(db).size, 0)

    const id = insertAsset(db, 'icloud\\2026\\move.jpg')
    saveMediaManifest(db, [raw('icloud\\2026\\move.jpg', 321, 4321)])
    db.prepare(`UPDATE assets SET file_path = ? WHERE id = ?`).run('import\\2026\\12\\move.jpg', id)
    moveManifestEntry(db, 'icloud\\2026\\move.jpg', 'import\\2026\\12\\move.jpg')
    const entries = readMediaManifest(db)
    assert.equal(entries.has('icloud/2026/move.jpg'), false)
    assert.deepEqual(entries.get('import/2026/12/move.jpg'), {
      relPath: 'import/2026/12/move.jpg',
      kind: 'image',
      size: 321,
      mtimeMs: 4321,
    })
    assert.equal(readManifestHeader(db)?.complete, true)

    // 找不到旧清单行 → 清单标为不可信，下一次完整重探
    moveManifestEntry(db, 'icloud/does-not-exist.jpg', 'import/new.jpg')
    assert.equal(readManifestHeader(db)?.complete, false)
  } finally {
    db.close()
  }
})
