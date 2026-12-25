/**
 * 增量登记联合配对（本批文件 × 库内已有资产）的确定性单测。
 *
 * 不依赖真实 HEIC/MOV 样本：直接构造最小 assets 表 + 注入 UUID，
 * 钉住「主图与实况视频分批到达时，增量登记如何配对/合并」的四条路径。
 */
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { test } from 'node:test'
import { pairIncrementalAssets } from './incremental.js'
import type { LibraryPaths } from '../core/libraryRuntime.js'
import type { ExistingMeta, ProbeCache, RawFile } from './types.js'

function fakeMeta(overrides: Partial<ExistingMeta> = {}): ExistingMeta {
  return {
    type: 'photo',
    width: 64,
    height: 64,
    duration: null,
    orientation: null,
    gpsLat: null,
    gpsLon: null,
    liveVideo: null,
    size: 100,
    mtimeMs: 1000,
    contentIdentifier: null,
    liveVideoCid: null,
    metaSource: null,
    source: 'icloud',
    takenAtUtc: '2026-12-25T00:00:00.000Z',
    takenAtLocal: '2026-12-25T08:00:00+08:00',
    tzOffsetMinutes: 480,
    tzSource: 'exif-offset',
    dateSource: 'exif-datetime',
    dateConfidence: 'high',
    datePrecision: 'second',
    dateRaw: null,
    ...overrides,
  }
}

function raw(relPath: string, kind: 'image' | 'video', size = 123, mtimeMs = 456): RawFile {
  return {
    relPath,
    absPath: path.join(path.sep, 'fake-root', relPath),
    fileName: relPath.split(/[\\/]/).pop() ?? relPath,
    kind,
    size,
    mtimeMs,
  }
}

function fakeProbe(cids: Record<string, string | null>): ProbeCache {
  return {
    cidOf: new Map(Object.entries(cids)),
    imageMeta: new Map(),
    videoMeta: new Map(),
    metaSource: new Map(),
  }
}

function makeDb(): Database.Database {
  const db = new Database(':memory:')
  db.exec(`CREATE TABLE assets (id INTEGER PRIMARY KEY, file_path TEXT NOT NULL, live_video TEXT)`)
  return db
}

const lib = { root: path.join(os.tmpdir(), 'fake-lib-root') } as unknown as LibraryPaths

test('联合配对：先到 HEIC 后到 MOV（库里已有独立视频行）→ 照片配成 live，旧视频行列入清理', () => {
  const db = makeDb()
  try {
    const movPath = 'icloud\\2026\\12\\25\\IMG_1_HEVC.MOV'
    const movMeta = fakeMeta({ type: 'video', contentIdentifier: 'uuid-1', size: 999, mtimeMs: 777 })
    db.prepare(`INSERT INTO assets (id, file_path, live_video) VALUES (1, ?, NULL)`).run(movPath)
    const existingMeta = new Map([[movPath, movMeta]])
    const heic = raw('icloud\\2026\\12\\25\\IMG_1.HEIC', 'image')
    const probe = fakeProbe({ [heic.relPath]: 'uuid-1' })

    const paired = pairIncrementalAssets(db, lib, [heic], existingMeta, probe)
    assert.equal(paired.assets.length, 1)
    assert.equal(paired.assets[0].image.relPath, heic.relPath, '新 HEIC 是主资产')
    assert.equal(paired.assets[0].liveVideo?.relPath, movPath, '库里的旧独立视频作为伴生视频')
    assert.equal(paired.assets[0].liveVideo?.size, 999, '既有伴生视频复用库内签名')
    assert.deepEqual(
      paired.supersededVideos.map((v) => v.rowId),
      [1],
      '旧独立视频行必须在合并后删除',
    )
    assert.equal(paired.manifestRepairFiles.length, 1)
    assert.equal(paired.manifestRepairFiles[0].relPath, movPath)
    assert.equal(paired.manifestRepairFiles[0].size, 999, '删旧行时要补回伴生视频清单签名')
  } finally {
    db.close()
  }
})

test('联合配对：先到 MOV 后到 HEIC（库里已有普通照片行）→ 原照片行升级为 live，不新增视频行', () => {
  const db = makeDb()
  try {
    const heicPath = 'icloud\\2026\\12\\25\\IMG_2.HEIC'
    const heicMeta = fakeMeta({ type: 'photo', contentIdentifier: 'uuid-2', liveVideo: null })
    db.prepare(`INSERT INTO assets (id, file_path, live_video) VALUES (2, ?, NULL)`).run(heicPath)
    const existingMeta = new Map([[heicPath, heicMeta]])
    const mov = raw('icloud\\2026\\12\\25\\IMG_2_HEVC.MOV', 'video')
    const probe = fakeProbe({ [mov.relPath]: 'uuid-2' })

    const paired = pairIncrementalAssets(db, lib, [mov], existingMeta, probe)
    assert.equal(paired.assets.length, 1)
    assert.equal(paired.assets[0].image.relPath, heicPath, '主资产仍是库里原来的 HEIC 行')
    assert.equal(paired.assets[0].liveVideo?.relPath, mov.relPath, '新 MOV 挂在实况视频位置')
    assert.equal(paired.assets[0].image.mtimeMs, 1000, '原照片用库内签名，入库走复用分支不重读')
    assert.equal(paired.supersededVideos.length, 0, '库里没有独立视频行可删')
    assert.equal(probe.cidOf.get(heicPath), 'uuid-2', '既有主图 UUID 注入探测缓存')
  } finally {
    db.close()
  }
})

test('联合配对：跨目录 + 视频改名也能靠 UUID 与库里已有照片配对', () => {
  const db = makeDb()
  try {
    const heicPath = 'icloud\\2018\\02\\04\\IMG_0032.HEIC'
    const heicMeta = fakeMeta({ type: 'photo', contentIdentifier: 'uuid-cross', liveVideo: null })
    db.prepare(`INSERT INTO assets (id, file_path, live_video) VALUES (3, ?, NULL)`).run(heicPath)
    const existingMeta = new Map([[heicPath, heicMeta]])
    const mov = raw('icloud\\2018\\02\\05\\renamed-clip-a1.mov', 'video')
    const probe = fakeProbe({ [mov.relPath]: 'uuid-cross' })

    const paired = pairIncrementalAssets(db, lib, [mov], existingMeta, probe)
    assert.equal(paired.assets.length, 1)
    assert.equal(paired.assets[0].image.relPath, heicPath)
    assert.equal(paired.assets[0].liveVideo?.relPath, mov.relPath)
  } finally {
    db.close()
  }
})

test('联合配对：历史拆分数据（照片行 + 独立视频行同在）→ 再次登记主图时合并并清掉旧视频行', () => {
  const db = makeDb()
  try {
    const heicPath = 'icloud\\2026\\12\\25\\IMG_3.HEIC'
    const movPath = 'icloud\\2026\\12\\25\\IMG_3_HEVC.MOV'
    db.prepare(`INSERT INTO assets (id, file_path, live_video) VALUES (4, ?, NULL)`).run(heicPath)
    db.prepare(`INSERT INTO assets (id, file_path, live_video) VALUES (5, ?, NULL)`).run(movPath)
    const existingMeta = new Map([
      [
        heicPath,
        fakeMeta({ type: 'photo', contentIdentifier: 'uuid-3', liveVideo: null, size: 100, mtimeMs: 1000 }),
      ],
      [movPath, fakeMeta({ type: 'video', contentIdentifier: 'uuid-3', size: 200, mtimeMs: 2000 })],
    ])
    // 同路径 HEIC 被重新登记（新签名），本批路径覆盖库内旧照片副本
    const heic = raw(heicPath, 'image', 101, 1001)
    const probe = fakeProbe({ [heicPath]: 'uuid-3' })

    const paired = pairIncrementalAssets(db, lib, [heic], existingMeta, probe)
    assert.equal(paired.assets.length, 1, '不应因为既有照片副本多出入库组')
    assert.equal(paired.assets[0].image.relPath, heicPath)
    assert.equal(paired.assets[0].image.size, 101, '主图使用本批新签名')
    assert.equal(paired.assets[0].liveVideo?.relPath, movPath)
    assert.deepEqual(
      paired.supersededVideos.map((v) => v.rowId),
      [5],
      '历史独立视频行被合并清理',
    )
  } finally {
    db.close()
  }
})

test('联合配对：UUID 冲突时不配对，未涉及本批的既有资产不会混进入库组', () => {
  const db = makeDb()
  try {
    const heicPath = 'icloud\\2026\\12\\25\\IMG_4.HEIC'
    const movPath = 'icloud\\2026\\12\\25\\IMG_4_HEVC.MOV'
    db.prepare(`INSERT INTO assets (id, file_path, live_video) VALUES (6, ?, NULL)`).run(heicPath)
    db.prepare(`INSERT INTO assets (id, file_path, live_video) VALUES (7, ?, NULL)`).run(movPath)
    const existingMeta = new Map([
      [heicPath, fakeMeta({ type: 'photo', contentIdentifier: 'uuid-a' })],
      [movPath, fakeMeta({ type: 'video', contentIdentifier: 'uuid-b' })],
    ])
    // 主图重新登记、UUID 仍是 uuid-a；库里的 MOV 是 uuid-b，两侧都有且不等 → 按规则绝不配对
    const heic = raw(heicPath, 'image', 101, 1001)
    const probe = fakeProbe({ [heicPath]: 'uuid-a' })

    const paired = pairIncrementalAssets(db, lib, [heic], existingMeta, probe)
    assert.equal(paired.assets.length, 1, '只登记本批 HEIC 自己，不把库里无关资产带进来')
    assert.equal(paired.assets[0].image.relPath, heicPath)
    assert.equal(paired.assets[0].liveVideo, null, 'UUID 冲突时文件名相同也不能配')
    assert.equal(paired.supersededVideos.length, 0, '冲突的既有视频行不能被误删')
  } finally {
    db.close()
  }
})
