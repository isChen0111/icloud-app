/**
 * 图片元数据适配测试
 *
 * 重点锁住：
 *   ① ExifTool 的 ExifDateTime 合并了亚秒/时区时，仍能拆回 dateResolver 需要的原始壁钟时间 + 独立字段；
 *   ② 新 iPhone HEIC（52 字节 ftyp）的宽高/方向/GPS/ContentIdentifier 能被读到；
 *   ③ JPEG 常见字符串形态（"6.0 mm"、"1/50"）能归一化成数字；
 *   ④ 单文件读取失败返回空对象，不抛异常、不影响后续读取。
 *
 * 真实新 HEIC 用例通过环境变量 ICLOUD_TEST_REAL_HEIC 提供样本；未设置时跳过，不把大图提交进仓库。
 */
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {
  imageFullMetaFromExifToolTags,
  imageMetaFromExifToolTags,
  readImageFullMeta,
  readImageMeta,
  readVideoMeta,
} from './index.js'
import { closeExifTool } from './exiftool.js'

after(async () => {
  await closeExifTool()
})

const UUID = '051D54CE-728A-4839-9434-00CB3649642A'

test('imageMetaFromExifToolTags：拆开 ExifDateTime 的亚秒/时区并映射全部扫描字段', () => {
  const meta = imageMetaFromExifToolTags({
    DateTimeOriginal: {
      year: 2026,
      month: 12,
      day: 20,
      hour: 18,
      minute: 29,
      second: 49,
      millisecond: 116,
      rawValue: '2026:12:20 18:29:49.116+08:00',
    },
    CreateDate: {
      year: 2026,
      month: 12,
      day: 20,
      hour: 18,
      minute: 29,
      second: 49,
      millisecond: 116,
      rawValue: '2026:12:20 18:29:49.116+08:00',
    },
    ModifyDate: {
      year: 2026,
      month: 12,
      day: 20,
      hour: 18,
      minute: 29,
      second: 49,
      rawValue: '2026:12:20 18:29:49+08:00',
    },
    OffsetTimeOriginal: '+08:00',
    OffsetTimeDigitized: '+08:00',
    SubSecTimeOriginal: 116,
    SubSecTimeDigitized: 116,
    Orientation: 6,
    ImageWidth: 5712,
    ImageHeight: 4284,
    GPSLatitude: 32.747953,
    GPSLongitude: 111.958611,
    ContentIdentifier: UUID,
  })

  assert.deepEqual(meta.dateRaw, {
    dateTimeOriginal: '2026:12:20 18:29:49',
    createDate: '2026:12:20 18:29:49',
    modifyDate: '2026:12:20 18:29:49',
    offsetTimeOriginal: '+08:00',
    offsetTimeDigitized: '+08:00',
    subSecTimeOriginal: '116',
    subSecTimeDigitized: '116',
  })
  assert.match(meta.dateTaken ?? '', /^2026-12-20T18:29:49[+-]\d{2}:\d{2}$/)
  assert.equal(meta.dateTimeOriginal, meta.dateTaken)
  assert.equal(meta.createDate, meta.dateTaken)
  assert.equal(meta.orientation, 6)
  assert.equal(meta.width, 5712)
  assert.equal(meta.height, 4284)
  assert.deepEqual(meta.gps, { lat: 32.747953, lon: 111.958611 })
  assert.equal(meta.contentIdentifier, UUID)
})

test('imageMetaFromExifToolTags：旧 iPhone 无偏移 HEIC 与字符串形态日期都能兼容', () => {
  const oldPhone = imageMetaFromExifToolTags({
    DateTimeOriginal: '2018:12:16 13:21:10',
    CreateDate: '2018:12:16 13:21:10',
    ModifyDate: '2018:12:16 13:21:10',
    SubSecTimeOriginal: 614,
    SubSecTimeDigitized: 614,
    Orientation: 6,
    ImageWidth: 4032,
    ImageHeight: 3024,
    ContentIdentifier: UUID,
  })
  assert.equal(oldPhone.dateRaw?.dateTimeOriginal, '2018:12:16 13:21:10')
  assert.equal(oldPhone.dateRaw?.offsetTimeOriginal, null)
  assert.equal(oldPhone.dateRaw?.subSecTimeOriginal, '614')
  assert.match(oldPhone.dateTimeOriginal ?? '', /^2018-12-16T13:21:10[+-]\d{2}:\d{2}$/)
  assert.equal(oldPhone.width, 4032)

  // 字符串日期里自带亚秒与偏移（ExifTool 的另一种返回形态）：仍按原子段保留前导零
  const stringDate = imageMetaFromExifToolTags({
    DateTimeOriginal: '2026:12:20 18:29:49.050+08:00',
  })
  assert.equal(stringDate.dateRaw?.dateTimeOriginal, '2026:12:20 18:29:49')
  assert.equal(stringDate.dateRaw?.subSecTimeOriginal, '050')
  assert.equal(stringDate.dateRaw?.offsetTimeOriginal, '+08:00')
})

test('imageMetaFromExifToolTags：GPS 方向 Ref 为 S/W 时转成负坐标', () => {
  const meta = imageMetaFromExifToolTags({
    GPSLatitude: `32 deg 44' 52.63"`,
    GPSLatitudeRef: 'S',
    GPSLongitude: 111.958611,
    GPSLongitudeRef: 'W',
  })
  assert.ok(meta.gps)
  assert.ok(Math.abs(meta.gps.lat - -(32 + 44 / 60 + 52.63 / 3600)) < 1e-6)
  assert.equal(meta.gps.lon, -111.958611)
})

test('imageMetaFromExifToolTags：非 UUID 的 ContentIdentifier 丢弃，空标签返回空字段', () => {
  const meta = imageMetaFromExifToolTags({ ContentIdentifier: 'not-a-uuid' })
  assert.equal(meta.contentIdentifier, null)
  assert.equal(meta.dateTaken, null)
  assert.equal(meta.gps, null)
  assert.equal(meta.orientation, null)
  assert.equal(meta.hasOriginalMetadata, false)
})

test('imageMetaFromExifToolTags：识别相机/原始拍摄元数据，极简日期 EXIF 不算原始元数据', () => {
  const minimal = imageMetaFromExifToolTags({
    DateTimeOriginal: '2024:05:06 10:00:00',
    CreateDate: '2024:05:06 10:00:00',
    ModifyDate: '2024:05:06 10:00:00',
    Orientation: 1,
  })
  assert.equal(minimal.hasOriginalMetadata, false)

  for (const tags of [
    { Make: 'DJI' },
    { Model: 'FC3170' },
    { Software: '10.05.19.06' },
    { CreatorTool: 'Lightroom' },
    { XMPToolkit: 'XMP Core 6.0.0' },
    { LensModel: 'iPhone 17 back camera' },
    { ISO: 100 },
    { FNumber: 1.8 },
    { FocalLength: '6.0 mm' },
    { ExposureTime: '1/100' },
    { ExposureCompensation: 0 },
    { GPSLatitude: 32.7, GPSLongitude: 111.9 },
    { ContentIdentifier: UUID },
  ]) {
    assert.equal(imageMetaFromExifToolTags(tags).hasOriginalMetadata, true, JSON.stringify(tags))
  }
})

test('imageFullMetaFromExifToolTags：信息面板字段映射（焦距单位/快门分数/曝光补偿）', () => {
  const full = imageFullMetaFromExifToolTags({
    DateTimeOriginal: '2026:12:20 18:29:49.116+08:00',
    Make: 'Apple',
    Model: 'iPhone 17',
    LensModel: 'iPhone 17 back dual wide camera 5.96mm f/1.6',
    ISO: 400,
    FNumber: 1.6,
    FocalLength: '6.0 mm',
    ExposureTime: '1/50',
    ExposureCompensation: 0,
    GPSLatitude: 32.747953,
    GPSLongitude: 111.958611,
  })
  assert.match(full.takenAt ?? '', /^2026-12-20T18:29:49[+-]\d{2}:\d{2}$/)
  assert.equal(full.make, 'Apple')
  assert.equal(full.model, 'iPhone 17')
  assert.equal(full.lens, 'iPhone 17 back dual wide camera 5.96mm f/1.6')
  assert.equal(full.iso, 400)
  assert.equal(full.fNumber, 1.6)
  assert.equal(full.focalLength, 6)
  assert.equal(full.exposureTime, 0.02)
  assert.equal(full.exposureBias, 0)
  assert.deepEqual(full.gps, { lat: 32.747953, lon: 111.958611 })
})

test('readImageMeta / readImageFullMeta：损坏或不存在的文件降级为空，不抛异常', async () => {
  const missing = 'F:/__definitely_missing_for_metadata_test__/x.heic'
  const meta = await readImageMeta(missing)
  assert.equal(meta.dateTaken, null)
  assert.equal(meta.width, null)
  assert.equal(meta.contentIdentifier, null)
  const full = await readImageFullMeta(missing)
  assert.equal(full.make, null)
  assert.equal(full.gps, null)
})

test('readImageMeta：真实新 iPhone HEIC（52 字节 ftyp）读出完整元数据', async (t) => {
  const sample = process.env.ICLOUD_TEST_REAL_HEIC
  if (!sample || !fs.existsSync(sample)) return t.skip('未设置 ICLOUD_TEST_REAL_HEIC 或样本不存在')

  const header = Buffer.alloc(8)
  const fd = fs.openSync(sample, 'r')
  fs.readSync(fd, header, 0, 8, 0)
  fs.closeSync(fd)
  assert.equal(header.readUInt32BE(0), 52, '样本应为 52 字节 ftyp 的新 iPhone HEIC')

  const meta = await readImageMeta(sample)
  assert.ok(meta.dateTaken, '应读出拍摄时间')
  assert.ok(meta.width && meta.width > 0, '应读出宽度')
  assert.ok(meta.height && meta.height > 0, '应读出高度')
  assert.ok(meta.orientation != null && meta.orientation >= 1 && meta.orientation <= 8)
  assert.match(
    meta.contentIdentifier ?? '',
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  )
  assert.ok(meta.gps, '应读出 GPS')

  const full = await readImageFullMeta(sample)
  assert.equal(full.make, 'Apple')
  assert.match(full.model ?? '', /^iPhone /)
  assert.ok(full.lens, '应读出镜头')
  assert.ok(full.iso && full.iso > 0, '应读出 ISO')
  assert.ok(full.fNumber && full.fNumber > 0, '应读出光圈')
  assert.ok(full.focalLength && full.focalLength > 0, '应读出焦距')
  assert.ok(full.exposureTime && full.exposureTime > 0, '应读出快门时间')
})

/** 本机实况样本目录（存在才跑，仓库里没有这些文件） */
const LIVE_SAMPLE_ROOT = 'F:/Agent Program/icloud-app-agent/TestPhotoLib/live-samples'

test('readImageMeta / readVideoMeta：真实 HEIC 与 MOV 的实况 UUID 对得上', async (t) => {
  const still = `${LIVE_SAMPLE_ROOT}/2018/02/03/IMG_0006.HEIC`
  const mov = `${LIVE_SAMPLE_ROOT}/2018/02/03/IMG_0006_HEVC.MOV`
  if (!fs.existsSync(still) || !fs.existsSync(mov)) return t.skip('本机无实况样本')

  const img = await readImageMeta(still)
  const video = await readVideoMeta(mov)
  assert.match(img.contentIdentifier ?? '', /^[0-9a-f-]{36}$/i)
  assert.equal(video.contentIdentifier, img.contentIdentifier)
  // 顺带确认没有为了 UUID 破坏原有字段
  assert.ok(img.dateTaken, '拍摄时间仍应解析成功')
  assert.ok(video.duration && video.duration > 0, '视频时长仍应解析成功')
  assert.ok(video.width && video.height, '视频分辨率仍应解析成功')
})
