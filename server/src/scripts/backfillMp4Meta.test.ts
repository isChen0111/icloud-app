import test from 'node:test'
import assert from 'node:assert/strict'
import { planAssetBackfill, type BackfillAssetRow } from './backfillMp4Meta.js'
import type { Mp4Probe, Mp4VideoMeta } from '../metadata/mp4/index.js'

const baseRow = (overrides: Partial<BackfillAssetRow> = {}): BackfillAssetRow => ({
  id: 1,
  type: 'video',
  filename: 'IMG_0001.MOV',
  file_path: 'icloud/2025/10/12/IMG_0001.MOV',
  live_video: null,
  content_identifier: '11111111-1111-1111-1111-111111111111',
  live_video_cid: null,
  file_mtime: null,
  taken_at_utc: '2025-10-12T03:04:53.000Z',
  taken_at_local: '2025-10-12T11:04:53+08:00',
  tz_offset_minutes: 480,
  tz_source: 'apple-offset',
  date_source: 'video-creation',
  date_confidence: 'medium',
  date_precision: 'second',
  date_raw: '2025-10-12T03:04:53Z',
  ...overrides,
})

const baseProbe = (overrides: Partial<Mp4Probe> = {}): Mp4Probe => ({
  contentIdentifier: null,
  duration: 10,
  width: 1920,
  height: 1080,
  creationTime: '2025-10-12T03:04:53.000Z',
  creationTimeKind: 'value',
  appleCreationDate: null,
  rotation: 0,
  colorTransfer: null,
  colorUncertain: false,
  videoCodec: 'hvc1',
  ...overrides,
})

const baseVm = (overrides: Partial<Mp4VideoMeta> = {}): Mp4VideoMeta => ({
  duration: 10,
  width: 1920,
  height: 1080,
  creationTime: '2025-10-12T03:04:53.000Z',
  creationTimeKind: 'value',
  appleCreationDate: null,
  contentIdentifier: null,
  hdr: false,
  ...overrides,
})

test('planAssetBackfill: 普通视频 Apple 拍摄时间覆盖旧 video-creation', () => {
  const row = baseRow()
  const vm = baseVm({ appleCreationDate: '2025-10-12T10:49:21+08:00' })
  const plan = planAssetBackfill(row, baseProbe({ appleCreationDate: vm.appleCreationDate }), vm)
  assert.equal(plan.problems.length, 0)
  assert.equal(plan.cidUpdate, null)
  assert.ok(plan.dateUpdate)
  assert.equal(plan.dateUpdate.localChanged, true)
  assert.equal(plan.dateUpdate.columns.date_source, 'video-apple-creation')
  assert.equal(plan.dateUpdate.columns.taken_at_utc, '2025-10-12T02:49:21.000Z')
})

test('planAssetBackfill: 实况视频侧缺失 UUID 时只补 live_video_cid', () => {
  const cid = 'AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA'
  const row = baseRow({
    type: 'live',
    file_path: 'icloud/2025/10/12/IMG_0001.HEIC',
    live_video: 'icloud/2025/10/12/IMG_0001.MOV',
    content_identifier: cid.toLowerCase(),
    live_video_cid: null,
    date_source: 'exif-datetime',
    date_confidence: 'high',
    taken_at_utc: '2025-10-12T03:04:53.000Z',
  })
  const vm = baseVm({ contentIdentifier: cid.toUpperCase() })
  const plan = planAssetBackfill(row, baseProbe({ contentIdentifier: cid }), vm)
  assert.equal(plan.problems.length, 0)
  assert.deepEqual(plan.cidUpdate, { column: 'live_video_cid', value: cid.toUpperCase() })
  assert.equal(plan.dateUpdate, null, '主图已有 EXIF 日期时不改主资产日期')
})

test('planAssetBackfill: 实况主图日期为兜底时提升为 live-pair-video', () => {
  const cid = 'BBBBBBBB-BBBB-BBBB-BBBB-BBBBBBBBBBBB'
  const row = baseRow({
    type: 'live',
    filename: 'IMG_0002.HEIC',
    file_path: 'icloud/2026/12/28/IMG_0002.HEIC',
    live_video: 'icloud/2026/12/28/IMG_0002.MOV',
    content_identifier: cid,
    live_video_cid: cid,
    date_source: 'icloudpd-asset-date',
    date_confidence: 'low',
    date_raw: 'mtime',
    taken_at_utc: '2026-12-28T13:46:35.000Z',
    taken_at_local: '2026-12-28T21:46:35+08:00',
  })
  const vm = baseVm({
    creationTime: '2026-12-28T13:46:35.000Z',
    appleCreationDate: '2026-12-28T21:46:35+08:00',
    contentIdentifier: cid,
  })
  const plan = planAssetBackfill(
    row,
    baseProbe({ appleCreationDate: vm.appleCreationDate, contentIdentifier: cid }),
    vm,
  )
  assert.equal(plan.problems.length, 0)
  assert.ok(plan.dateUpdate)
  assert.equal(plan.dateUpdate.localChanged, false, '本地显示时间不变，只提升日期来源')
  assert.equal(plan.dateUpdate.columns.date_source, 'live-pair-video')
  assert.equal(plan.dateUpdate.columns.date_confidence, 'medium')
  assert.equal(plan.dateUpdate.columns.date_raw, 'paired-video:2026-12-28T21:46:35+08:00')
})

test('planAssetBackfill: UUID 冲突进入 problems，不生成写入计划', () => {
  const row = baseRow({
    type: 'live',
    live_video: 'icloud/2025/10/12/IMG_0001.MOV',
    content_identifier: 'BBBBBBBB-BBBB-BBBB-BBBB-BBBBBBBBBBBB',
    live_video_cid: 'AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA',
  })
  const vm = baseVm({ contentIdentifier: 'CCCCCCCC-CCCC-CCCC-CCCC-CCCCCCCCCCCC' })
  const plan = planAssetBackfill(row, baseProbe(), vm)
  assert.equal(plan.cidUpdate, null)
  assert.equal(plan.problems.length, 1)
  assert.match(plan.problems[0]!, /UUID 冲突/)
})

test('planAssetBackfill: colorUncertain 透传，解析失败阻断', () => {
  const plan = planAssetBackfill(baseRow(), baseProbe({ colorUncertain: true }), baseVm())
  assert.equal(plan.colorUncertain, true)
  assert.equal(plan.problems.length, 0)

  const failed = planAssetBackfill(baseRow(), null, null)
  assert.match(failed.problems[0]!, /解析失败/)
})
