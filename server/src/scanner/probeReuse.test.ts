import { testInLibrary as test } from '../test-utils/libraryScope.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { probeAll } from './probe.js'
import { manifestKey } from './manifest.js'
import { scanProgress } from './state.js'
import type { ExistingMeta, RawFile } from './types.js'

function fakeFile(relPath: string, kind: 'image' | 'video'): RawFile {
  return {
    relPath,
    absPath: `Z:\\not-exists\\${relPath}`,
    fileName: relPath.split(/[\\/]/).pop() ?? relPath,
    kind,
    size: 123,
    mtimeMs: 456,
  }
}

function existing(overrides: Partial<ExistingMeta> = {}): ExistingMeta {
  return {
    type: 'photo',
    width: 64,
    height: 64,
    duration: null,
    orientation: null,
    gpsLat: null,
    gpsLon: null,
    liveVideo: null,
    size: 123,
    mtimeMs: 456,
    contentIdentifier: null,
    liveVideoCid: null,
    metaSource: null,
    source: 'icloud',
    takenAtUtc: '2026-12-15T16:00:00.000Z',
    takenAtLocal: '2026-12-16T00:00:00+08:00',
    tzOffsetMinutes: 480,
    tzSource: 'exif-offset',
    dateSource: 'exif-datetime',
    dateConfidence: 'high',
    datePrecision: 'second',
    dateRaw: null,
    ...overrides,
  }
}

test('probeAll：未变化的主资产与带清单提示的实况伴生视频都不触发文件探测', async () => {
  const img = fakeFile('icloud\\2026\\12\\16\\IMG_1.HEIC', 'image')
  const mov = fakeFile('icloud\\2026\\12\\16\\IMG_1.mov', 'video')
  const existingMeta = new Map<string, ExistingMeta>([
    [img.relPath, existing({ contentIdentifier: 'uuid-photo' })],
  ])
  const hints = new Map<string, string | null>([[manifestKey(mov.relPath), 'uuid-live']])

  // 文件路径故意指向不存在位置：只要发生真实探测就会失败/超时，能够证明走的是复用
  const probe = await probeAll([img, mov], existingMeta, { liveVideoCidHints: hints })
  assert.equal(probe.cidOf.get(img.relPath), 'uuid-photo')
  assert.equal(probe.cidOf.get(mov.relPath), 'uuid-live')
  assert.equal(probe.imageMeta.size, 0)
  assert.equal(probe.videoMeta.size, 0)
})

test('probeAll：伴生视频提示值为 null 时也复用空标识，不触发探测', async () => {
  const mov = fakeFile('icloud\\2026\\12\\16\\IMG_2.mov', 'video')
  const hints = new Map<string, string | null>([[manifestKey(mov.relPath), null]])
  const probe = await probeAll([mov], new Map(), { liveVideoCidHints: hints })
  assert.equal(probe.cidOf.get(mov.relPath), null)
  assert.equal(probe.videoMeta.size, 0)
})

test('probeAll：首个文件完成即上报进度，不再等满 200 个', async () => {
  const img = fakeFile('icloud\\2026\\12\\16\\IMG_3.HEIC', 'image')
  const existingMeta = new Map<string, ExistingMeta>([
    [img.relPath, existing({ contentIdentifier: 'uuid-photo' })],
  ])
  scanProgress.scannedFiles = 0
  scanProgress.message = ''
  try {
    await probeAll([img], existingMeta)
    assert.equal(scanProgress.scannedFiles, 1)
    assert.equal(scanProgress.message, '读取实况标识 1/1')
  } finally {
    scanProgress.scannedFiles = 0
    scanProgress.message = ''
  }
})

/** 构造一个最小但字段完整的 ISO BMFF（moov/mvhd + trak/tkhd），只给 mp4Probe 解析用 */
function minimalMp4(): Buffer {
  const box = (type: string, ...parts: Buffer[]): Buffer => {
    const body = Buffer.concat(parts)
    const head = Buffer.alloc(8)
    head.writeUInt32BE(8 + body.length, 0)
    head.write(type, 4, 'latin1')
    return Buffer.concat([head, body])
  }
  // mvhd v0：creation=2024-01-01 UTC（Mac 纪元秒）、timescale=600、duration=2400（4 秒）
  const mvhd = Buffer.alloc(20)
  mvhd.writeUInt32BE(1704067200 + 2082844800, 4)
  mvhd.writeUInt32BE(600, 12)
  mvhd.writeUInt32BE(2400, 16)
  // tkhd v0：matrix 全 0（rotation=0），尾部 16.16 定点宽高 = 1920x1080
  const tkhd = Buffer.alloc(84)
  tkhd.writeUInt32BE(1920 * 65536, 76)
  tkhd.writeUInt32BE(1080 * 65536, 80)
  return box('moov', box('mvhd', mvhd), box('trak', box('tkhd', tkhd)))
}

test('probeAll：增量少量 MP4 也默认走纯 JS 快路径，字段完整时 metaSource=container', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-fast-path-'))
  try {
    const absPath = path.join(dir, 'clip.mp4')
    fs.writeFileSync(absPath, minimalMp4())
    const stat = fs.statSync(absPath)
    const file: RawFile = {
      relPath: 'import/clip.mp4',
      absPath,
      fileName: 'clip.mp4',
      kind: 'video',
      size: stat.size,
      mtimeMs: stat.mtimeMs,
    }
    const probe = await probeAll([file], new Map())
    assert.equal(probe.metaSource.get(file.relPath), 'container')
    const vm = probe.videoMeta.get(file.relPath)
    assert.equal(vm?.width, 1920)
    assert.equal(vm?.height, 1080)
    assert.equal(vm?.duration, 4)
    assert.equal(vm?.creationTime, '2024-01-01T00:00:00.000Z')
    assert.equal(probe.cidOf.get(file.relPath), null)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
