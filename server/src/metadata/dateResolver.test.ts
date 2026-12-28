/**
 * 统一日期解析器（metadata/dateResolver.ts）表驱动单测
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  parseExifDateTime,
  parseOffsetMinutes,
  parseIsoWithOffset,
  resolveFromImageMeta,
  resolveFallbackDate,
  resolveMediaDate,
  mergeDateResolution,
  makeResolution,
  type DateResolution,
} from './dateResolver.js'
import type { ImageMeta, VideoMeta } from './index.js'

function img(
  raw: Partial<NonNullable<ImageMeta['dateRaw']>> = {},
  extra: Partial<ImageMeta> = {},
): ImageMeta {
  return {
    dateTaken: null,
    dateTimeOriginal: null,
    createDate: null,
    dateRaw: {
      dateTimeOriginal: null,
      createDate: null,
      modifyDate: null,
      offsetTimeOriginal: null,
      offsetTimeDigitized: null,
      subSecTimeOriginal: null,
      subSecTimeDigitized: null,
      ...raw,
    },
    hasOriginalMetadata: false,
    orientation: null,
    width: null,
    height: null,
    gps: null,
    contentIdentifier: null,
    ...extra,
  }
}

function vid(over: Partial<VideoMeta> = {}): VideoMeta {
  return { duration: null, width: null, height: null, creationTime: null, contentIdentifier: null, ...over }
}

test('parseExifDateTime：真实日历与哨兵过滤', () => {
  assert.ok(parseExifDateTime('2024:02:29 12:00:00'))
  assert.equal(parseExifDateTime('2023:02:30 12:00:00'), null, '2 月 30 日非法')
  assert.equal(parseExifDateTime('2024:13:01 00:00:00'), null)
  assert.equal(parseExifDateTime('1970:01:01 00:00:00'), null, 'epoch 哨兵')
  assert.equal(parseExifDateTime('0000:00:00 00:00:00'), null)
  assert.equal(parseExifDateTime('1980:01:01 00:00:00'), null, '1980 零点哨兵')
  assert.equal(parseExifDateTime('2024/09/13 08:40'), null, '缺秒不接受')
  assert.equal(parseExifDateTime('2024-09-13T08:40:28')?.y, 2024, 'ISO 风格分隔可解析')
  assert.equal(parseExifDateTime('2024:09:13 08:40:28.123')?.ms, 123)
})

test('parseOffsetMinutes / parseIsoWithOffset：正负偏移、Z、跨日跨年', () => {
  assert.equal(parseOffsetMinutes('+08:00'), 480)
  assert.equal(parseOffsetMinutes('+0800'), 480)
  assert.equal(parseOffsetMinutes('-05:30'), -330)
  assert.equal(parseOffsetMinutes('Z'), 0)
  assert.equal(parseOffsetMinutes('+25:00'), null)
  const a = parseIsoWithOffset('2022-11-25T14:20:31+0800')
  assert.equal(a?.ms, Date.UTC(2022, 10, 25, 6, 20, 31))
  const b = parseIsoWithOffset('2024-01-01T00:30:00+09:00')
  assert.equal(b?.ms, Date.UTC(2023, 11, 31, 15, 30, 0), '跨年按绝对时刻换算')
  const c = parseIsoWithOffset('2023-03-01T00:10:00-0500')
  assert.equal(c?.ms, Date.UTC(2023, 2, 1, 5, 10, 0), '负偏移跨日')
})

test('EXIF：带偏移与亚秒先还原绝对时刻，置信度高，不补写 EXIF', () => {
  const im = img({
    dateTimeOriginal: '2022:04:04 20:44:26',
    offsetTimeOriginal: '+08:00',
    subSecTimeOriginal: '290',
  })
  const r = resolveFromImageMeta(im)
  assert.equal(r?.takenAtUtc, '2022-04-04T12:44:26.290Z')
  assert.equal(r?.tzSource, 'exif-offset')
  assert.equal(r?.dateSource, 'exif-datetime')
  assert.equal(r?.dateConfidence, 'high')
  assert.equal(r?.datePrecision, 'subsecond')
  assert.equal(r?.canPatchExif, false)
  assert.match(r!.takenAtLocal, /[+-]\d{2}:\d{2}$/)
})

test('EXIF：无偏移按运行机器本地时区解释；CreateDate 次优先且允许补写', () => {
  const im = img({ dateTimeOriginal: '2024:06:01 10:00:00' })
  const r = resolveFromImageMeta(im)
  assert.equal(r?.takenAtUtc, new Date(2024, 5, 1, 10, 0, 0).toISOString())
  assert.equal(r?.tzSource, 'assumed-machine')
  assert.equal(r?.canPatchExif, false)

  const cr = resolveFromImageMeta(img({ createDate: '2024:06:01 10:00:00' }))
  assert.equal(cr?.dateSource, 'exif-create')
  assert.equal(cr?.dateConfidence, 'medium')
  assert.equal(cr?.canPatchExif, true)
})

test('EXIF：非法日期不产出结果（交由兜底链）', () => {
  const im = img({ dateTimeOriginal: '2023:02:30 10:00:00', createDate: '0000:00:00 00:00:00' })
  assert.equal(resolveFromImageMeta(im), null)
})

test('icloudpd 补写识别：无偏移、三时间一致、与目录/mtime 同秒 → medium + 禁补写', () => {
  const mtime = new Date(2024, 4, 6, 10, 0, 0).getTime()
  const im = img({
    dateTimeOriginal: '2024:05:06 10:00:00',
    createDate: '2024:05:06 10:00:00',
    modifyDate: '2024:05:06 10:00:00',
  })
  const r = resolveFromImageMeta(im, { relPath: 'icloud/2024/05/06/A.JPG', mtimeMs: mtime })
  assert.equal(r?.dateSource, 'exif-icloudpd-patched')
  assert.equal(r?.dateConfidence, 'medium')
  assert.equal(r?.tzSource, 'assumed-machine')
  assert.equal(r?.canPatchExif, false)

  // 原始相机 EXIF（有 OffsetTimeOriginal）不能误判成 icloudpd 补写
  const cam = resolveFromImageMeta(img({ ...im.dateRaw, offsetTimeOriginal: '+08:00' }), {
    relPath: 'icloud/2024/05/06/A.JPG',
    mtimeMs: mtime,
  })
  assert.equal(cam?.dateSource, 'exif-datetime')
})

test('icloudpd 补写识别：带相机/原始元数据的原生 JPEG 不误判为旧补写', () => {
  const mtime = new Date(2024, 4, 6, 10, 0, 0).getTime()
  const raw = {
    dateTimeOriginal: '2024:05:06 10:00:00',
    createDate: '2024:05:06 10:00:00',
    modifyDate: '2024:05:06 10:00:00',
  }
  const original = resolveFromImageMeta(img(raw, { hasOriginalMetadata: true }), {
    relPath: 'icloud/2024/05/06/A.JPG',
    mtimeMs: mtime,
  })
  assert.equal(original?.dateSource, 'exif-datetime')
  assert.equal(original?.dateConfidence, 'high')
  assert.equal(original?.datePrecision, 'second')
  assert.equal(original?.canPatchExif, false)

  // 没有原始元数据的极简三日期 EXIF 仍然按旧补写识别
  const patched = resolveFromImageMeta(img(raw, { hasOriginalMetadata: false }), {
    relPath: 'icloud/2024/05/06/A.JPG',
    mtimeMs: mtime,
  })
  assert.equal(patched?.dateSource, 'exif-icloudpd-patched')
  assert.equal(patched?.dateConfidence, 'medium')
})

test('视频：Apple Keys creationdate 优先并保留偏移语义；creation_time 为 UTC 中等置信度', () => {
  const a = resolveMediaDate({
    kind: 'video',
    videoMeta: vid({
      appleCreationDate: '2022-11-25T14:20:31+0800',
      creationTime: '2022-11-25T06:20:31.000000Z',
    }),
  })
  assert.equal(a?.takenAtUtc, '2022-11-25T06:20:31.000Z')
  assert.equal(a?.dateSource, 'video-apple-creation')
  assert.equal(a?.dateConfidence, 'high')

  const b = resolveMediaDate({
    kind: 'video',
    videoMeta: vid({ creationTime: '2022-11-25T06:20:31.000000Z' }),
  })
  assert.equal(b?.takenAtUtc, '2022-11-25T06:20:31.000Z')
  assert.equal(b?.dateSource, 'video-creation')
  assert.equal(b?.dateConfidence, 'medium')
})

test('兜底：目录与 mtime 同日取 mtime（秒级），异日退目录零点；1970 哨兵拒绝', () => {
  const mtime = new Date(2025, 1, 19, 14, 12, 57).getTime()
  const sameDay = resolveFallbackDate({ relPath: 'icloud/2025/02/19/A.JPG', mtimeMs: mtime })
  assert.equal(sameDay?.dateSource, 'icloudpd-asset-date')
  assert.equal(sameDay?.dateConfidence, 'low')
  assert.equal(sameDay?.datePrecision, 'second')
  assert.equal(sameDay?.takenAtLocal.slice(0, 19), '2025-02-19T14:12:57')

  const otherDay = resolveFallbackDate({
    relPath: 'icloud/2025/02/19/A.JPG',
    mtimeMs: new Date(2026, 8, 4, 10, 18).getTime(),
  })
  assert.equal(otherDay?.datePrecision, 'day')
  assert.equal(otherDay?.takenAtLocal.slice(0, 10), '2025-02-19')
  assert.equal(otherDay?.dateConfidence, 'low')

  assert.equal(resolveFallbackDate({ relPath: 'icloud/1970/01/01/A.JPG', mtimeMs: 0 }), null)
})

test('上传时刻兜底：mtime-upload-fallback / low / 禁止补写 EXIF', () => {
  const r = resolveFallbackDate({ mtimeMs: Date.now(), uploadMtimeTrusted: false })
  assert.equal(r?.dateSource, 'mtime-upload-fallback')
  assert.equal(r?.dateConfidence, 'low')
  assert.equal(r?.canPatchExif, false)

  const local = resolveFallbackDate({ mtimeMs: Date.now(), uploadMtimeTrusted: true })
  assert.equal(local?.dateSource, 'mtime')
  assert.equal(local?.canPatchExif, true)
})

test('实况：主图无 EXIF 时用配对 MOV 元数据回填', () => {
  const im = img({})
  const pairedVideoMeta = vid({ appleCreationDate: '2024-03-01T12:00:00+0800' })
  const r = resolveMediaDate({
    kind: 'image',
    imageMeta: im,
    pairedVideoMeta,
    mtimeMs: new Date(2026, 0, 1).getTime(),
  })
  assert.equal(r?.dateSource, 'live-pair-video')
  assert.equal(r?.takenAtUtc, '2024-03-01T04:00:00.000Z')
  assert.equal(r?.dateConfidence, 'medium')
  assert.equal(r?.canPatchExif, true)

  // 主图有真实 EXIF 时不被视频覆盖
  const withExif = resolveMediaDate({
    kind: 'image',
    imageMeta: img({ dateTimeOriginal: '2023:01:01 00:00:00' }),
    pairedVideoMeta,
    mtimeMs: Date.now(),
  })
  assert.equal(withExif?.dateSource, 'exif-datetime')
})

test('稳定性合并：mtime-only / 高置信度遇兜底不降级 / 新元数据可覆盖旧低置信度', () => {
  const exif = makeResolution(Date.UTC(2020, 0, 1, 4, 0, 0), {
    dateSource: 'exif-datetime',
    dateConfidence: 'high',
    datePrecision: 'second',
    tzSource: 'exif-offset',
    dateRaw: '2020:01:01 12:00:00',
  }) as DateResolution
  const mtime = makeResolution(Date.UTC(2026, 0, 1, 4, 0, 0), {
    dateSource: 'mtime',
    dateConfidence: 'low',
    datePrecision: 'second',
    tzSource: 'library-machine',
    dateRaw: 'mtime',
    canPatchExif: true,
  }) as DateResolution

  assert.equal(mergeDateResolution(exif, mtime, { sizeChanged: false }), exif, 'mtime-only 不改日期')
  assert.equal(mergeDateResolution(exif, mtime, { sizeChanged: true }), exif, '元数据剥离不降级高置信度')
  assert.equal(mergeDateResolution(exif, exif, { sizeChanged: true }), exif)

  const freshExif = makeResolution(Date.UTC(2019, 5, 1, 4, 0, 0), {
    dateSource: 'exif-datetime',
    dateConfidence: 'high',
    datePrecision: 'second',
    tzSource: 'exif-offset',
    dateRaw: '2019:06:01 12:00:00',
  }) as DateResolution
  assert.equal(
    mergeDateResolution(exif, freshExif, { sizeChanged: true }),
    freshExif,
    '真正替换文件用新 EXIF',
  )
})
