/**
 * 删除接口单元测试（审查 R-15 / R-16）
 *
 * 两条不变量：
 *   ① 源文件删不掉（非 ENOENT）→ 该资产的 DB 行必须保留，否则文件残留、记录消失，
 *      下次扫描以新 id 复活（用户的忽略/失败状态丢失）
 *   ② 扫描 / 同步在途时 DELETE 一律 409，避免与删除对账、icloudpd 写盘互相踩
 */
import { testInLibrary as test, overridePathsForTest } from '../test-utils/libraryScope.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { unlinkAssetFiles, filterDeletable, selectDeletable } from '../assets/fileOps.js'
import { resolveProvenance, toDto, toDtoList, type AssetRow } from '../assets/dto.js'
import { getMovedIds, newBatchId, writeBatch } from '../migrate/store.js'
import { assertIdle } from '../core/jobs.js'
import { scanProgress } from '../scanner/index.js'
import { syncState, resetSyncState } from '../icloudpd/state.js'

function errno(code: string): NodeJS.ErrnoException {
  const e = new Error(code) as NodeJS.ErrnoException
  e.code = code
  return e
}

test('unlinkAssetFiles：ENOENT 视为删除成功（用户手动删过 / 上次删了一半）', () => {
  const failed = unlinkAssetFiles('C:/lib', 1, ['2024/09/01/IMG_1.HEIC'], () => {
    throw errno('ENOENT')
  })
  assert.deepEqual(failed, [])
})

test('unlinkAssetFiles：EPERM（被占用）→ 报告失败，带 id / path / code', () => {
  const failed = unlinkAssetFiles('C:/lib', 42, ['2024/09/01/IMG_1.HEIC'], () => {
    throw errno('EPERM')
  })
  assert.equal(failed.length, 1)
  assert.equal(failed[0].id, 42)
  assert.equal(failed[0].code, 'EPERM')
  assert.match(failed[0].path, /IMG_1\.HEIC$/)
})

test('unlinkAssetFiles：主文件成功、实况视频失败 → 只报实况视频', () => {
  const tried: string[] = []
  const failed = unlinkAssetFiles(
    'C:/lib',
    7,
    ['2024/09/01/IMG_7.HEIC', '2024/09/01/IMG_7_HEVC.MOV'],
    (p) => {
      tried.push(p)
      if (p.endsWith('.MOV')) throw errno('EBUSY')
    },
  )
  assert.equal(tried.length, 2)
  assert.equal(failed.length, 1)
  assert.match(failed[0].path, /MOV$/)
  assert.equal(failed[0].code, 'EBUSY')
})

test('unlinkAssetFiles：无实况视频（null）不产生失败项', () => {
  const failed = unlinkAssetFiles('C:/lib', 3, ['2024/09/01/IMG_3.HEIC', null], () => {})
  assert.deepEqual(failed, [])
})

test('filterDeletable：文件删除失败的资产被排除在 DB 删除之外（R-15 核心）', () => {
  const rows = [{ id: 1 }, { id: 2 }, { id: 3 }]
  const deletable = filterDeletable(rows, new Set([2]))
  assert.deepEqual(
    deletable.map((r) => r.id),
    [1, 3],
  )
})

test('selectDeletable：不在 allowed 里的条目绝不能删 DB 行（2026-12-09 事故回归）', () => {
  // 现场：云端删除失败 → 该条被跳过 unlink（所以不在 unlinkFailedIds）→
  // 旧实现直接拿全部 rows 过滤，于是 DB 行被删、磁盘文件还在，文件变孤儿。
  const rows = [{ id: 1 }, { id: 2 }, { id: 3 }]
  const allowed = new Set([1, 3]) // 2 是云端失败的，只允许删 1 和 3
  const deletable = selectDeletable(rows, allowed, new Set())
  assert.deepEqual(
    deletable.map((r) => r.id),
    [1, 3],
    '2 必须保留，否则文件成孤儿',
  )
})

test('selectDeletable：allowed 与 unlink 失败同时成立时，两个条件都要满足', () => {
  const rows = [{ id: 1 }, { id: 2 }, { id: 3 }]
  const allowed = new Set([1, 2])
  const deletable = selectDeletable(rows, allowed, new Set([2]))
  assert.deepEqual(
    deletable.map((r) => r.id),
    [1],
    '2 文件没删掉，3 云端没删成，都保留',
  )
})

test('selectDeletable：全部通过时才全部删', () => {
  const rows = [{ id: 1 }, { id: 2 }]
  assert.deepEqual(
    selectDeletable(rows, new Set([1, 2]), new Set()).map((r) => r.id),
    [1, 2],
  )
})

test('assertIdle(delete-asset)：扫描中 → 409，文案指向「删除照片」', () => {
  resetSyncState()
  scanProgress.status = 'scanning'
  assert.equal(assertIdle('delete-asset'), '照片库扫描进行中，请稍候再删除照片')
  scanProgress.status = 'idle'
})

test('assertIdle(delete-asset)：同步中 → 409，文案指向「删除照片」', () => {
  scanProgress.status = 'idle'
  resetSyncState()
  syncState.status = 'running'
  assert.equal(assertIdle('delete-asset'), '同步任务执行中，请先等待完成或取消后再删除照片')
  resetSyncState()
})

test('assertIdle(delete-asset)：空闲 → 放行', () => {
  resetSyncState()
  scanProgress.status = 'idle'
  assert.equal(assertIdle('delete-asset'), null)
})

test('resolveProvenance：云端目录一律 cloud，导入目录按台账分 migrated / local', () => {
  const moved = new Set([11557])
  // 云端目录里不可能有迁移产物（迁移是搬出去的），台账写错也不该影响它
  assert.equal(resolveProvenance('icloud', 11557, moved), 'cloud')
  assert.equal(resolveProvenance('icloud', 1, moved), 'cloud')
  // 导入目录 + 台账记着 moved → 已迁出云端
  assert.equal(resolveProvenance('import', 11557, moved), 'migrated')
  // 导入目录 + 台账没有 → 从未上过云端（其他设备导入 / 上传）
  assert.equal(resolveProvenance('import', 12897, moved), 'local')
})

function assetRow(over: Partial<AssetRow> & { id: number }): AssetRow {
  return {
    type: 'photo',
    filename: `IMG_${over.id}.HEIC`,
    source: 'icloud',
    width: 100,
    height: 100,
    duration: null,
    orientation: 1,
    gps_lat: null,
    gps_lon: null,
    file_mtime: 123,
    taken_at_utc: '2026-01-01T00:00:00.000Z',
    taken_at_local: '2026-01-01T08:00:00+08:00',
    tz_offset_minutes: 480,
    date_source: 'exif-datetime',
    date_confidence: 'high',
    date_precision: 'second',
    date_raw: null,
    ...over,
  }
}

test('toDtoList：调用方传入一次台账；import 按 migrated/local 区分，icloud 恒为 cloud', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'assets-dto-'))
  try {
    overridePathsForTest({ cacheDir: dir })
    fs.mkdirSync(path.join(dir, 'migrate-batches'), { recursive: true })
    writeBatch({
      batchId: newBatchId(),
      libraryId: 1,
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      ackAt: null,
      entries: [
        {
          id: 2,
          filename: 'IMG_2.MOV',
          size: 10,
          dateTaken: '2026-01-01T08:00:00+08:00',
          fromPath: 'icloud/2026/01/01/IMG_2.MOV',
          toPath: 'import/2026/01/01/IMG_2.MOV',
          cloudDeleted: true,
          status: 'moved',
          at: new Date().toISOString(),
        },
      ],
    })

    const items = toDtoList(
      [
        assetRow({ id: 1, source: 'icloud' }),
        assetRow({ id: 2, source: 'import' }),
        assetRow({ id: 3, source: 'import' }),
      ],
      getMovedIds(),
    )
    assert.deepEqual(
      items.map((i) => i.provenance),
      ['cloud', 'migrated', 'local'],
    )
    // 单行入口与批量口径一致
    assert.equal(toDto(assetRow({ id: 3, source: 'import' }), new Set([3])).provenance, 'migrated')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
