/**
 * 日期回填核心逻辑与校验测试（不碰真实照片库）
 *
 * 覆盖：
 *  - dry-run 只读：不写库、不写 FTS；
 *  - apply：日期新列 + 兼容列 date_taken + FTS 同步更新，其他列不动，校验通过；
 *  - 幂等：重跑默认只处理 legacy/NULL 行，二次执行零目标零写入；
 *  - 跳过缺失文件：保留原行、校验明确报 legacySource，不伪造日期；
 *  - 校验器能发现 FTS 漂移/日期列异常；
 *  - 备份：VACUUM INTO 单文件、完整性检查、行数一致、不覆盖已有备份；
 *  - 真实文件探测：只读不改文件；EXIF 日期正确解析；越界路径拒绝。
 */
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import sharp from 'sharp'
import { initializeLibraryDb } from '../db/libraryMigrations.js'
import { makeResolution, type DateResolution, type DateSource } from '../metadata/dateResolver.js'
import { toDateCompact, toLocalIso } from '../utils/date.js'
import {
  backupLibraryDb,
  probeAssetDateFromDisk,
  runDateBackfill,
  verifyLibraryDates,
  type BackfillRow,
  type DateProbeFn,
} from './dateBackfill.js'
import { toDto } from '../assets/dto.js'
import { isExifToolAvailable, writeDateTaken, closeExifTool } from '../metadata/exifWrite.js'

after(async () => {
  await closeExifTool()
})

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function openLibrary(dir: string): Database.Database {
  const db = new Database(path.join(dir, 'library.db'))
  db.pragma('journal_mode = WAL')
  initializeLibraryDb(db)
  return db
}

interface InsertOverrides {
  file_path: string
  type?: string
  filename?: string
  live_video?: string | null
  date_taken?: string
  file_size?: number | null
  file_mtime?: number | null
  width?: number | null
  height?: number | null
  /** 默认按 v8 迁移后的旧库形态写入 legacy */
  legacy?: boolean
  date_source?: string
  taken_at_utc?: string
  taken_at_local?: string
  tz_offset_minutes?: number
  tz_source?: string
  date_confidence?: string
  date_precision?: string
  date_raw?: string | null
}

function insertAsset(db: Database.Database, over: InsertOverrides): number {
  const filename = over.filename ?? path.basename(over.file_path)
  const dateTaken = over.date_taken ?? '2015-02-19T14:12:00+08:00'
  const legacy = over.legacy !== false && over.date_source !== 'exif-datetime'
  let vals: {
    taken_at_utc: string
    taken_at_local: string
    tz_offset_minutes: number
    tz_source: string
    date_source: string
    date_confidence: string
    date_precision: string
    date_raw: string | null
  }
  if (over.date_source === 'exif-datetime' && over.taken_at_utc && over.taken_at_local) {
    vals = {
      taken_at_utc: over.taken_at_utc,
      taken_at_local: over.taken_at_local,
      tz_offset_minutes: over.tz_offset_minutes ?? 480,
      tz_source: over.tz_source ?? 'exif-offset',
      date_source: over.date_source,
      date_confidence: over.date_confidence ?? 'high',
      date_precision: over.date_precision ?? 'second',
      date_raw: over.date_raw ?? '2024:01:02 03:04:05',
    }
  } else {
    // 测试夹具模拟 v8 迁移后的旧库形态：直接写旧 date_taken 派生出的 legacy 列（生产代码已不再生造 legacy）
    const d = new Date(dateTaken)
    assert.ok(!Number.isNaN(d.getTime()), '测试夹具 date_taken 必须可解析')
    const local = toLocalIso(d)
    assert.ok(local, '测试夹具 date_taken 必须可格式化')
    vals = {
      taken_at_utc: over.taken_at_utc ?? new Date(Math.floor(d.getTime())).toISOString(),
      taken_at_local: over.taken_at_local ?? local,
      tz_offset_minutes: over.tz_offset_minutes ?? -d.getTimezoneOffset(),
      tz_source: over.tz_source ?? (legacy ? 'legacy' : 'library-machine'),
      date_source: over.date_source ?? (legacy ? 'legacy' : 'mtime'),
      date_confidence: over.date_confidence ?? (legacy ? 'medium' : 'low'),
      date_precision: over.date_precision ?? 'second',
      date_raw: over.date_raw === undefined ? dateTaken : over.date_raw,
    }
  }
  const id = (
    db
      .prepare(
        `INSERT INTO assets (file_path, type, filename, date_taken, width, height, live_video, file_size, file_mtime, source,
           taken_at_utc, taken_at_local, tz_offset_minutes, tz_source, date_source, date_confidence, date_precision, date_raw)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'icloud', ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
      )
      .get(
        over.file_path,
        over.type ?? 'photo',
        filename,
        dateTaken,
        over.width ?? 100,
        over.height ?? 80,
        over.live_video ?? null,
        over.file_size ?? 1234,
        over.file_mtime ?? 1700000000000,
        vals.taken_at_utc,
        vals.taken_at_local,
        vals.tz_offset_minutes,
        vals.tz_source,
        vals.date_source,
        vals.date_confidence,
        vals.date_precision,
        vals.date_raw,
      ) as { id: number }
  ).id
  db.prepare(
    `INSERT INTO assets_fts(rowid, search_text, date_taken, date_compact) VALUES (?, lower(?), ?, ?)`,
  ).run(id, filename, dateTaken, toDateCompact(dateTaken))
  return id
}

function freshDate(
  source: DateSource,
  isoLocal: string,
  opts: { confidence?: 'high' | 'medium' | 'low'; precision?: 'second' | 'subsecond' | 'day'; raw?: string | null; tzSource?: string } = {},
): DateResolution {
  const ms = Date.parse(isoLocal)
  const res = makeResolution(ms, {
    dateSource: source,
    dateConfidence: opts.confidence ?? 'high',
    datePrecision: opts.precision ?? 'second',
    tzSource: (opts.tzSource ?? 'exif-offset') as never,
    dateRaw: opts.raw === undefined ? 'EXIF:2015:02:19 14:12:00' : opts.raw,
  })
  assert.ok(res, 'freshDate 夹具必须合法')
  return res
}

test('dry-run：只读预演，不修改资产表与 FTS', async () => {
  const dir = tempDir('date-backfill-dry-')
  const db = openLibrary(dir)
  try {
    const id1 = insertAsset(db, { file_path: 'icloud/2015/02/19/A.JPG' })
    const id2 = insertAsset(db, { file_path: 'icloud/2015/02/19/B.JPG', type: 'video', filename: 'B.MOV' })
    const newer = freshDate('exif-datetime', '2024-01-02T03:04:05+08:00')
    const id3 = insertAsset(db, {
      file_path: 'icloud/2024/01/02/C.JPG',
      date_taken: newer.takenAtLocal,
      date_source: 'exif-datetime',
      taken_at_utc: newer.takenAtUtc,
      taken_at_local: newer.takenAtLocal,
      tz_offset_minutes: newer.tzOffsetMinutes,
      tz_source: newer.tzSource,
      date_confidence: 'high',
      date_precision: 'second',
    })
    const probes: number[] = []
    const probe: DateProbeFn = async (row) => {
      probes.push(row.id)
      if (row.type === 'video') {
        return {
          status: 'ok',
          resolution: freshDate('video-apple-creation', '2022-11-25T14:20:31+08:00', {
            raw: '2022-11-25T14:20:31+0800',
            tzSource: 'apple-offset',
          }),
        }
      }
      return { status: 'ok', resolution: freshDate('exif-datetime', '2015-02-19T14:12:00+08:00') }
    }

    const before = db
      .prepare(`SELECT id, date_taken, taken_at_utc, taken_at_local, date_source, tz_source FROM assets ORDER BY id`)
      .all()
    const ftsBefore = db.prepare(`SELECT rowid, date_taken, date_compact FROM assets_fts ORDER BY rowid`).all()
    const report = await runDateBackfill(db, { rootDir: dir, apply: false, probe })

    assert.equal(report.mode, 'dry-run')
    assert.equal(report.totalAssets, 3)
    assert.equal(report.targets, 2, '默认只处理 legacy 行，不碰已升级行')
    assert.deepEqual(probes.sort(), [id1, id2].sort())
    assert.equal(report.updated, 2)
    assert.equal(report.verification, null)
    assert.equal(report.changes.length, 2)
    assert.equal(report.bySource['exif-datetime'], 1)
    assert.equal(report.bySource['video-apple-creation'], 1)
    assert.equal(id3 > 0, true)

    assert.deepEqual(
      db.prepare(`SELECT id, date_taken, taken_at_utc, taken_at_local, date_source, tz_source FROM assets ORDER BY id`).all(),
      before,
      'dry-run 不得修改资产表',
    )
    assert.deepEqual(
      db.prepare(`SELECT rowid, date_taken, date_compact FROM assets_fts ORDER BY rowid`).all(),
      ftsBefore,
      'dry-run 不得修改 FTS',
    )
  } finally {
    db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('apply：更新日期新列、date_taken 兼容列、FTS，校验通过且二次执行幂等', async () => {
  const dir = tempDir('date-backfill-apply-')
  const db = openLibrary(dir)
  try {
    const id1 = insertAsset(db, { file_path: 'icloud/2015/02/19/A.JPG', live_video: 'icloud/2015/02/19/A.MOV', type: 'live' })
    const id2 = insertAsset(db, { file_path: 'icloud/2015/02/19/B.MOV', type: 'video', filename: 'B.MOV' })
    const id3 = insertAsset(db, { file_path: 'my/2016/01/02/OLD.JPG', type: 'photo', date_taken: '2016-01-02T09:30:00+08:00' })
    const freshVid = freshDate('video-creation', '2024-06-01T08:00:00+08:00', {
      confidence: 'medium',
      raw: '2024-06-01T00:00:00.000000Z',
      tzSource: 'library-machine',
    })
    const freshImg = freshDate('exif-datetime', '2015-02-19T14:12:00+08:00')
    const freshPair = freshDate('live-pair-video', '2015-02-19T14:12:00+08:00', {
      confidence: 'medium',
      raw: 'paired-video:2022-11-25T14:20:31+0800',
      tzSource: 'apple-offset',
    })
    const probe: DateProbeFn = async (row) => {
      if (row.id === id1) return { status: 'ok', resolution: freshPair, usedPairedVideo: true }
      if (row.id === id2) return { status: 'ok', resolution: freshVid }
      return { status: 'ok', resolution: freshImg }
    }

    const report = await runDateBackfill(db, { rootDir: dir, apply: true, probe, batchSize: 2 })
    assert.equal(report.updated, 3)
    assert.equal(report.skipped, 0)
    assert.equal(report.pairedVideoUsed, 1)
    assert.ok(report.verification, 'apply 必须带全量校验')
    assert.equal(report.verification.ok, true, JSON.stringify(report.verification?.problems))
    assert.equal(report.verification.totalAssets, 3)

    const row1 = db.prepare(`SELECT * FROM assets WHERE id=?`).get(id1) as Record<string, unknown>
    assert.equal(row1.type, 'live', '非日期列不得被触碰')
    assert.equal(row1.live_video, 'icloud/2015/02/19/A.MOV')
    assert.equal(row1.width, 100)
    assert.equal(row1.date_source, 'live-pair-video')
    assert.equal(row1.date_confidence, 'medium')
    assert.equal(row1.tz_source, 'apple-offset')
    assert.equal(row1.date_taken, freshPair.takenAtLocal)
    assert.equal(row1.taken_at_local, freshPair.takenAtLocal)
    assert.equal(row1.taken_at_utc, freshPair.takenAtUtc)

    const row2 = db.prepare(`SELECT * FROM assets WHERE id=?`).get(id2) as Record<string, unknown>
    assert.equal(row2.date_source, 'video-creation')
    assert.equal(row2.taken_at_utc, freshVid.takenAtUtc)
    assert.equal(row2.date_taken, freshVid.takenAtLocal)

    const row3 = db.prepare(`SELECT * FROM assets WHERE id=?`).get(id3) as Record<string, unknown>
    assert.equal(row3.date_source, 'exif-datetime')

    const fts1 = db.prepare(`SELECT date_taken, date_compact FROM assets_fts WHERE rowid=?`).get(id1) as {
      date_taken: string
      date_compact: string
    }
    assert.equal(fts1.date_taken, freshPair.takenAtLocal)
    assert.equal(fts1.date_compact, toDateCompact(freshPair.takenAtLocal))

    // 页面 DTO：兼容字段与本地日期一致、来源不再是 legacy
    const dto = toDto({
      id: id1,
      type: row1.type as string,
      filename: row1.filename as string,
      source: row1.source as string,
      width: 100,
      height: 80,
      duration: null,
      orientation: null,
      gps_lat: null,
      gps_lon: null,
      file_mtime: 1700000000000,
      taken_at_utc: row1.taken_at_utc as string,
      taken_at_local: row1.taken_at_local as string,
      tz_offset_minutes: row1.tz_offset_minutes as number,
      date_source: row1.date_source as string,
      date_confidence: row1.date_confidence as string,
      date_precision: row1.date_precision as string,
      date_raw: row1.date_raw as string | null,
    })
    assert.equal(dto.dateTaken, freshPair.takenAtLocal)
    assert.equal(dto.dateSource, 'live-pair-video')
    assert.notEqual(dto.dateSource, 'legacy')

    // 幂等：默认目标已清空，重跑零目标零写入
    const changesBefore = (db.prepare(`SELECT total_changes() AS c`).get() as { c: number }).c
    const second = await runDateBackfill(db, { rootDir: dir, apply: true, probe })
    assert.equal(second.targets, 0)
    assert.equal(second.updated, 0)
    assert.equal(second.verification?.ok, true)
    const changesAfter = (db.prepare(`SELECT total_changes() AS c`).get() as { c: number }).c
    assert.equal(changesAfter, changesBefore, '二次执行不得写库')
  } finally {
    db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('跳过缺失/不可读/探测失败：保留旧行不伪造日期，校验明确失败', async () => {
  const dir = tempDir('date-backfill-skip-')
  const db = openLibrary(dir)
  try {
    const missingId = insertAsset(db, { file_path: 'icloud/2015/02/19/MISSING.JPG' })
    const before = db.prepare(`SELECT * FROM assets WHERE id=?`).get(missingId)
    const ftsBefore = db.prepare(`SELECT * FROM assets_fts WHERE rowid=?`).get(missingId)
    const probe: DateProbeFn = async () => ({ status: 'missing' })
    const report = await runDateBackfill(db, { rootDir: dir, apply: true, probe })
    assert.equal(report.updated, 0)
    assert.equal(report.skipped, 1)
    assert.equal(report.skippedByStatus.missing, 1)
    assert.equal(report.skippedRows[0]?.filePath, 'icloud/2015/02/19/MISSING.JPG')
    assert.deepEqual(db.prepare(`SELECT * FROM assets WHERE id=?`).get(missingId), before)
    assert.deepEqual(db.prepare(`SELECT * FROM assets_fts WHERE rowid=?`).get(missingId), ftsBefore)
    assert.equal(report.verification?.ok, false)
    assert.ok((report.verification?.problems.legacySource ?? 0) >= 1)
    assert.ok((report.verification?.samples ?? []).some((s) => s.includes(`id=${missingId}`)))
  } finally {
    db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('校验器：能发现 FTS 日期漂移和兼容列不一致', async () => {
  const dir = tempDir('date-backfill-verify-')
  const db = openLibrary(dir)
  try {
    const id = insertAsset(db, { file_path: 'icloud/2015/02/19/A.JPG' })
    const ok = await runDateBackfill(db, {
      rootDir: dir,
      apply: true,
      probe: async () => ({ status: 'ok', resolution: freshDate('exif-datetime', '2015-02-19T14:12:00+08:00') }),
    })
    assert.equal(ok.verification?.ok, true)
    assert.equal(id, 1)

    // 亚秒场景：taken_at_utc 带毫秒、taken_at_local 到秒，属正常数据不应误报
    const utcNow = (db.prepare(`SELECT taken_at_utc FROM assets WHERE id=?`).get(id) as { taken_at_utc: string }).taken_at_utc
    db.prepare(`UPDATE assets SET taken_at_utc=? WHERE id=?`).run(`${utcNow.slice(0, 19)}.559Z`, id)
    const sub = verifyLibraryDates(db)
    assert.equal(sub.ok, true, `亚秒 UTC 与秒级本地时间同秒时应通过: ${sub.samples.join('; ')}`)
    db.prepare(`UPDATE assets SET taken_at_utc=? WHERE id=?`).run(utcNow, id)

    // 投毒 1：FTS date_taken 改错
    db.prepare(`UPDATE assets_fts SET date_taken='2000-01-01T00:00:00+08:00' WHERE rowid=?`).run(id)
    let v = verifyLibraryDates(db)
    assert.equal(v.ok, false)
    assert.ok(v.problems.ftsDateMismatch >= 1)
    assert.equal(v.problems.ftsDateCompactMismatch, 0, '只改 date_taken 时 compact 仍与主表一致，不应误报')

    // 投毒 2：date_compact 也改错
    db.prepare(`UPDATE assets_fts SET date_compact='20000101T000000' WHERE rowid=?`).run(id)
    v = verifyLibraryDates(db)
    assert.equal(v.ok, false)
    assert.ok(v.problems.ftsDateCompactMismatch >= 1)

    // 投毒 3：删掉 FTS 行
    db.prepare(`DELETE FROM assets_fts WHERE rowid=?`).run(id)
    v = verifyLibraryDates(db)
    assert.equal(v.ok, false)
    assert.equal(v.problems.ftsMissingRows, 1)

    // 修复 FTS 后再投毒兼容列
    const good = db.prepare(`SELECT filename, date_taken FROM assets WHERE id=?`).get(id) as {
      filename: string
      date_taken: string
    }
    db.prepare(`INSERT INTO assets_fts(rowid, search_text, date_taken, date_compact) VALUES (?, lower(?), ?, ?)`).run(
      id,
      good.filename,
      good.date_taken,
      toDateCompact(good.date_taken),
    )
    // 注意：上一步复原了 FTS；再检查基准应为通过
    assert.equal(verifyLibraryDates(db).ok, true, '恢复后应通过（确认校验器不误报）')
    db.prepare(`UPDATE assets SET taken_at_local='2015-02-20T14:12:00+08:00' WHERE id=?`).run(id)
    v = verifyLibraryDates(db)
    assert.equal(v.ok, false)
    assert.ok(v.problems.utcLocalMismatch >= 1)
    assert.ok(v.problems.dateTakenMismatch >= 1)
  } finally {
    db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('backupLibraryDb：生成可独立打开、完整性通过且行数一致的备份，不覆盖已有文件', () => {
  const dir = tempDir('date-backfill-backup-')
  const db = openLibrary(dir)
  try {
    insertAsset(db, { file_path: 'icloud/2015/02/19/A.JPG' })
    const dest = path.join(dir, 'backups', 'a.db')
    const backup = backupLibraryDb(db, dest)
    assert.equal(backup.path, dest)
    assert.equal(backup.rows, 1)
    assert.ok(backup.bytes > 0)
    const b = new Database(dest, { readonly: true, fileMustExist: true })
    try {
      assert.equal(b.pragma('integrity_check', { simple: true }), 'ok')
      assert.equal((b.prepare(`SELECT COUNT(*) AS c FROM assets`).get() as { c: number }).c, 1)
    } finally {
      b.close()
    }
    assert.throws(() => backupLibraryDb(db, dest), /已存在/)
  } finally {
    db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('probeAssetDateFromDisk：只读原文件；EXIF 日期正确；缺失/越界路径安全返回', async (t) => {
  const available = await isExifToolAvailable()
  if (!available) {
    t.skip('exiftool 不可用，跳过真实 EXIF 探测用例')
    return
  }
  const dir = tempDir('date-backfill-probe-')
  const root = path.join(dir, 'photos')
  fs.mkdirSync(path.join(root, 'icloud', '2015', '05', '03'), { recursive: true })
  const abs = path.join(root, 'icloud', '2015', '05', '03', 'IMG_1.jpg')
  await sharp({ create: { width: 16, height: 16, channels: 3, background: '#336699' } }).jpeg().toFile(abs)
  const iso = toLocalIso(new Date(2015, 4, 3, 11, 46, 57))!
  await writeDateTaken(abs, iso)
  const before = fs.statSync(abs)

  const baseRow: BackfillRow = {
    id: 1,
    file_path: 'icloud/2015/05/03/IMG_1.jpg',
    type: 'photo',
    filename: 'IMG_1.jpg',
    live_video: null,
    date_taken: null,
    file_size: before.size,
    file_mtime: Math.trunc(before.mtimeMs),
    taken_at_utc: null,
    taken_at_local: null,
    tz_offset_minutes: null,
    tz_source: null,
    date_source: null,
    date_confidence: null,
    date_precision: null,
    date_raw: null,
  }
  try {
    const outcome = await probeAssetDateFromDisk(baseRow, root)
    assert.equal(outcome.status, 'ok')
    assert.equal(outcome.signatureChanged, false)
    assert.equal(outcome.resolution?.dateSource, 'exif-datetime')
    assert.equal(outcome.resolution?.takenAtLocal, iso)
    const after = fs.statSync(abs)
    assert.equal(after.size, before.size, '探测不得修改原文件内容/大小')
    assert.equal(Math.trunc(after.mtimeMs), Math.trunc(before.mtimeMs), '探测不得修改原文件 mtime')

    const missing = await probeAssetDateFromDisk({ ...baseRow, file_path: 'icloud/2015/05/03/MISSING.jpg' }, root)
    assert.equal(missing.status, 'missing')

    const unsafe = await probeAssetDateFromDisk({ ...baseRow, file_path: '../outside.jpg' }, root)
    assert.equal(unsafe.status, 'unsafe-path')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('verifyLibraryDates：月份聚合与首页排序 SQL 对真实更新后的库通过', async () => {
  const dir = tempDir('date-backfill-page-')
  const db = openLibrary(dir)
  try {
    insertAsset(db, { file_path: 'icloud/2015/02/19/A.JPG', date_taken: '2015-02-19T14:12:00+08:00' })
    insertAsset(db, { file_path: 'icloud/2015/02/19/B.JPG', date_taken: '2015-02-19T14:12:00+08:00' })
    const report = await runDateBackfill(db, {
      rootDir: dir,
      apply: true,
      probe: async (row) => ({
        status: 'ok',
        resolution:
          row.id === 1
            ? freshDate('exif-datetime', '2015-02-19T14:12:00+08:00')
            : freshDate('video-apple-creation', '2020-03-04T05:06:07+08:00', {
                raw: '2020-03-04T05:06:07+0800',
                tzSource: 'apple-offset',
              }),
      }),
    })
    assert.equal(report.verification?.ok, true)
    assert.equal(report.verification?.monthCount, 2)
    assert.equal(report.verification?.firstPageCount, 2)
    const months = db
      .prepare(`SELECT DISTINCT substr(taken_at_local,1,7) AS ym FROM assets ORDER BY ym`)
      .all() as { ym: string }[]
    assert.deepEqual(
      months.map((m) => m.ym),
      ['2015-02', '2020-03'],
    )
  } finally {
    db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})