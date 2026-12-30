/**
 * MP4/MOV 纯 JS 解析模块单元测试（不 spawn ffprobe）。
 *
 * 用合成的 box 树覆盖真实文件里踩过的边界：
 * - 多个 meta（轨道级在前、容器级在后）、每个 meta 的 keys 作用域独立
 * - QuickTime meta 省略/包含 version+flags 两种写法、UTF-16 文本
 * - 只从视频轨 stsd 找 colr（不能被音轨 colr 或 moov 里第一个 colr 干扰）
 * - 10-bit HEVC/AV1 无 colr → colorUncertain，不武断当 SDR
 * - 64 位 box、size=0、截断/坏长度容错
 * - validation 边界与 rotation 符号（与 ffprobe 同口径）
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { readBox } from './box.js'
import { parseMoov, probeMp4 } from './index.js'
import { isHdrTransfer, hdrFromFfprobeName, readColrTransfer } from './color.js'
import { validateMp4Probe } from './validate.js'
import type { Mp4Probe } from './types.js'

const UUID = '02DCEE37-674E-45DB-8827-6F9247450230'
const CID_KEY = 'com.apple.quicktime.content.identifier'
const APPLE_DATE_KEY = 'com.apple.quicktime.creationdate'

function u32(n: number): Buffer {
  const b = Buffer.alloc(4)
  b.writeUInt32BE(n, 0)
  return b
}

function rawBox(type: Buffer, body: Buffer): Buffer {
  const head = Buffer.alloc(8)
  head.writeUInt32BE(8 + body.length, 0)
  type.copy(head, 4, 0, 4)
  return Buffer.concat([head, body])
}

function box(type: string, ...parts: Buffer[]): Buffer {
  return rawBox(Buffer.from(type, 'latin1'), Buffer.concat(parts))
}

function fullBox(type: string, version: number, flags: number, ...parts: Buffer[]): Buffer {
  const flagsBuf = Buffer.alloc(4)
  flagsBuf[0] = version
  flagsBuf.writeUIntBE(flags, 1, 3)
  return box(type, flagsBuf, ...parts)
}

function bytes4(s: string): Buffer {
  return Buffer.from(s, 'latin1')
}

function boxWith4cc(type: string, body: Buffer): Buffer {
  const head = Buffer.alloc(8)
  head.writeUInt32BE(8 + body.length, 0)
  head.write(type, 4, 4, 'latin1')
  return Buffer.concat([head, body])
}

function mvhd(creation: number, timescale = 600, duration = 600): Buffer {
  const body = Buffer.alloc(20)
  body[0] = 0
  body.writeUInt32BE(creation, 4)
  body.writeUInt32BE(0, 8)
  body.writeUInt32BE(timescale, 12)
  body.writeUInt32BE(duration, 16)
  return box('mvhd', body)
}

type Rotation = 0 | 90 | -90 | 180

function tkhd(width: number, height: number, rotation: Rotation = 0): Buffer {
  const body = Buffer.alloc(84)
  body[0] = 0
  // matrix 起于 bodyStart + 40
  const m = 40
  if (rotation === 0) {
    body.writeInt32BE(0x00010000, m)
    body.writeInt32BE(0x00010000, m + 16)
  } else if (rotation === -90) {
    // ffprobe displaymatrix: b>0 → -90（常见竖拍 iPhone 视频）
    body.writeInt32BE(0x00010000, m + 4)
    body.writeInt32BE(-0x00010000, m + 12)
  } else if (rotation === 90) {
    body.writeInt32BE(-0x00010000, m + 4)
    body.writeInt32BE(0x00010000, m + 12)
  } else {
    body.writeInt32BE(-0x00010000, m)
    body.writeInt32BE(-0x00010000, m + 16)
  }
  body.writeUInt32BE(Math.round(width * 65536), 76)
  body.writeUInt32BE(Math.round(height * 65536), 80)
  return box('tkhd', body)
}

function colrBox(kind: string, primaries: number, transfer: number, matrix: number): Buffer {
  const body = Buffer.alloc(kind === 'nclc' ? 10 : 11)
  body.write(kind, 0, 'latin1')
  body.writeUInt16BE(primaries, 4)
  body.writeUInt16BE(transfer, 6)
  body.writeUInt16BE(matrix, 8)
  return box('colr', body)
}

function sampleEntry(type: string, children: Buffer[] = []): Buffer {
  // visual sample entry 固定头 78 字节（从 box body 起点算）
  return box(type, Buffer.alloc(78), ...children)
}

function hvcC(bitDepthLumaMinus8: number): Buffer {
  const body = Buffer.alloc(23)
  body[17] = bitDepthLumaMinus8 & 0x07
  return box('hvcC', body)
}

function av1C(highBitDepth: boolean): Buffer {
  const body = Buffer.alloc(4)
  body[2] = highBitDepth ? 0x40 : 0x00
  return box('av1C', body)
}

function avcC(profileIdc: number): Buffer {
  const body = Buffer.alloc(4)
  body[1] = profileIdc
  return box('avcC', body)
}

function stsd(entry: Buffer): Buffer {
  return fullBox('stsd', 0, 0, u32(1), entry)
}

function trakWith(
  entry: Buffer | null,
  width: number,
  height: number,
  rotation: Rotation = 0,
  extra: Buffer[] = [],
): Buffer {
  const stsdBox = fullBox('stsd', 0, 0, u32(entry ? 1 : 0), ...(entry ? [entry] : []))
  const stbl = box('stbl', stsdBox)
  const minf = box('minf', stbl)
  const mdia = box('mdia', minf)
  const children = [tkhd(width, height, rotation), ...extra, mdia]
  return box('trak', ...children)
}

function dataBox(text: string, dataType: 1 | 2 = 1): Buffer {
  let payload: Buffer
  if (dataType === 1) payload = Buffer.from(text, 'utf8')
  else payload = Buffer.from(text, 'utf16le').swap16()
  return box('data', u32(dataType), u32(0), payload)
}

function ilstBox(items: Array<{ index: number; text: string; dataType?: 1 | 2 }>): Buffer {
  const children = items.map((item) => {
    const body = Buffer.concat([dataBox(item.text, item.dataType ?? 1)])
    return rawBox(u32(item.index), body)
  })
  return box('ilst', ...children)
}

function keysBox(keys: string[], full: boolean): Buffer {
  const entries = keys.map((key) => {
    const size = 8 + Buffer.byteLength(key, 'utf8')
    return Buffer.concat([u32(size), u32(0), Buffer.from(key, 'utf8')])
  })
  const payload = Buffer.concat([u32(keys.length), ...entries])
  return full ? fullBox('keys', 0, 0, payload) : box('keys', payload)
}

function metaBox(opts: {
  keys: string[]
  items: Array<{ index: number; text: string; dataType?: 1 | 2 }>
  fullMeta?: boolean
  fullKeys?: boolean
  extra?: Buffer[]
}): Buffer {
  const content = [...(opts.extra ?? []), keysBox(opts.keys, opts.fullKeys ?? true), ilstBox(opts.items)]
  if (opts.fullMeta ?? true) return fullBox('meta', 0, 0, ...content)
  return box('meta', ...content)
}

function moovBox(...children: Buffer[]): Buffer {
  return box('moov', ...children)
}

function parseMoovBox(moov: Buffer): Mp4Probe {
  const parsed = readBox(moov, 0, moov.length)
  assert.ok(parsed && parsed.type === 'moov')
  return parseMoov(moov, parsed)
}

function validMetaProbe(): Mp4Probe {
  return {
    contentIdentifier: UUID,
    duration: 3.5,
    width: 1920,
    height: 1080,
    creationTime: '2024-09-13T00:40:28.000Z',
    creationTimeKind: 'value',
    appleCreationDate: '2024-09-13T08:40:28+0800',
    rotation: 0,
    colorTransfer: null,
    colorUncertain: false,
    videoCodec: 'hvc1',
  }
}

test('readColrTransfer：nclx/nclc 取出 transfer，ICC/截断返回 null', () => {
  const nclx = colrBox('nclx', 9, 18, 9)
  assert.equal(readColrTransfer(nclx, readBox(nclx, 0, nclx.length)!), 18)
  const nclc = colrBox('nclc', 9, 18, 9)
  assert.equal(readColrTransfer(nclc, readBox(nclc, 0, nclc.length)!), 18)
  const icc = colrBox('rICC', 0, 0, 0)
  assert.equal(readColrTransfer(icc, readBox(icc, 0, icc.length)!), null)
  const truncatedBody = Buffer.concat([Buffer.from('nclx', 'latin1'), Buffer.alloc(4)])
  const truncated = box('colr', truncatedBody)
  assert.equal(readColrTransfer(truncated, readBox(truncated, 0, truncated.length)!), null)
})

test('isHdrTransfer / hdrFromFfprobeName：PQ/HLG 才视为 HDR', () => {
  assert.equal(isHdrTransfer(16), true)
  assert.equal(isHdrTransfer(18), true)
  assert.equal(isHdrTransfer(1), false)
  assert.equal(isHdrTransfer(null), false)
  assert.equal(hdrFromFfprobeName('smpte2084'), true)
  assert.equal(hdrFromFfprobeName('arib-std-b67'), true)
  assert.equal(hdrFromFfprobeName('bt709'), false)
  assert.equal(hdrFromFfprobeName('unknown'), null)
  assert.equal(hdrFromFfprobeName(null), null)
})

test('probeMp4：多个 meta 中优先读容器级 meta，不读第一个轨道级 meta', () => {
  const trackMeta = metaBox({
    keys: ['com.apple.quicktime.lens.model'],
    items: [{ index: 1, text: 'iPhone lens' }],
  })
  const containerMeta = metaBox({
    keys: [CID_KEY, APPLE_DATE_KEY],
    items: [
      { index: 1, text: UUID },
      { index: 2, text: '2026-12-24T10:20:30+0800' },
    ],
  })
  // 故意把轨道 meta 放在容器 meta 前面，模拟新版 iPhone MOV
  const moov = moovBox(
    mvhd(3_900_000_000, 600, 900),
    trakWith(sampleEntry('hvc1', [colrBox('nclx', 9, 18, 9)]), 1920, 1080, -90, [trackMeta]),
    containerMeta,
  )
  const probe = parseMoovBox(moov)
  assert.equal(probe.contentIdentifier, UUID)
  assert.equal(probe.appleCreationDate, '2026-12-24T10:20:30+0800')
  assert.equal(probe.creationTimeKind, 'value')
  assert.equal(probe.rotation, -90)
  assert.equal(probe.width, 1920)
  assert.equal(probe.height, 1080)
  assert.equal(probe.colorTransfer, 18)
  assert.equal(probe.colorUncertain, false)
})

test('probeMp4：每个 meta 的 keys 作用域独立，轨道 keys 不污染容器 ilst', () => {
  const trackMeta = metaBox({
    keys: ['com.apple.quicktime.lens.model', 'com.apple.quicktime.model'],
    items: [
      { index: 1, text: 'Lens A' },
      { index: 2, text: 'iPhone 17 Pro' },
    ],
  })
  // 容器 meta 只有 1 个 key（CID），但 ilst 也有 index 2 的值；
  // 若错误复用轨道 keys，会把 index 2 当 contentType 或产生错值
  const containerMeta = metaBox({
    keys: [CID_KEY],
    items: [
      { index: 1, text: UUID },
      { index: 2, text: 'should-not-be-read' },
    ],
  })
  const moov = moovBox(
    mvhd(3_900_000_000, 600, 600),
    trakWith(sampleEntry('hvc1'), 1920, 1080, 0, [trackMeta]),
    containerMeta,
  )
  const probe = parseMoovBox(moov)
  assert.equal(probe.contentIdentifier, UUID)
  assert.equal(probe.appleCreationDate, null)
})

test('probeMp4：容器级缺失 key 时可回退轨道级 meta 查找', () => {
  const trackMeta = metaBox({ keys: [CID_KEY], items: [{ index: 1, text: UUID }] })
  const containerMeta = metaBox({
    keys: [APPLE_DATE_KEY],
    items: [{ index: 1, text: '2026-01-02T03:04:05+0800' }],
  })
  const moov = moovBox(
    mvhd(3_900_000_000, 600, 600),
    trakWith(sampleEntry('hvc1'), 1920, 1080, 0, [trackMeta]),
    containerMeta,
  )
  const probe = parseMoovBox(moov)
  assert.equal(probe.contentIdentifier, UUID)
  assert.equal(probe.appleCreationDate, '2026-01-02T03:04:05+0800')
})

test('probeMp4：QuickTime 省略 version/flags 的 meta/keys 也能解析', () => {
  const meta = metaBox({
    keys: [CID_KEY, APPLE_DATE_KEY],
    items: [
      { index: 1, text: UUID },
      { index: 2, text: '2025-05-06T07:08:09+0800' },
    ],
    fullMeta: false,
    fullKeys: false,
  })
  const moov = moovBox(mvhd(3_900_000_000, 600, 600), trakWith(sampleEntry('hvc1'), 1920, 1080, 0), meta)
  const probe = parseMoovBox(moov)
  assert.equal(probe.contentIdentifier, UUID)
  assert.equal(probe.appleCreationDate, '2025-05-06T07:08:09+0800')
})

test('probeMp4：UTF-16 data 值可正确解码', () => {
  const meta = metaBox({
    keys: [CID_KEY, APPLE_DATE_KEY],
    items: [
      { index: 2, text: '2025-05-06T07:08:09+0800', dataType: 2 },
      { index: 1, text: UUID, dataType: 2 },
    ],
  })
  const moov = moovBox(mvhd(3_900_000_000, 600, 600), trakWith(sampleEntry('hvc1'), 1920, 1080, 0), meta)
  const probe = parseMoovBox(moov)
  assert.equal(probe.contentIdentifier, UUID)
  assert.equal(probe.appleCreationDate, '2025-05-06T07:08:09+0800')
})

test('probeMp4：colr 只从视频轨 stsd 读取，不被音轨 colr 干扰', () => {
  const audio = trakWith(sampleEntry('mp4a', [colrBox('nclx', 9, 18, 9)]), 0, 0)
  const video = trakWith(sampleEntry('avc1', [colrBox('nclx', 1, 1, 1), avcC(100)]), 1920, 1080)
  const moov = moovBox(mvhd(3_900_000_000, 600, 600), audio, video)
  const probe = parseMoovBox(moov)
  assert.equal(probe.width, 1920)
  assert.equal(probe.colorTransfer, 1)
  assert.equal(probe.colorUncertain, false)
  assert.equal(probe.videoCodec, 'avc1')
})

test('probeMp4：10-bit HEVC 无 colr 标记 colorUncertain，validate 后 hdr=null', () => {
  const moov = moovBox(
    mvhd(3_900_000_000, 600, 600),
    trakWith(sampleEntry('hvc1', [hvcC(2)]), 1920, 1080, -90),
  )
  const probe = parseMoovBox(moov)
  assert.equal(probe.colorTransfer, null)
  assert.equal(probe.colorUncertain, true)
  const vm = validateMp4Probe(probe)
  assert.ok(vm)
  assert.equal(vm.hdr, null)
})

test('probeMp4：8-bit HEVC 无 colr 不标 colorUncertain（按 SDR 处理）', () => {
  const moov = moovBox(mvhd(3_900_000_000, 600, 600), trakWith(sampleEntry('hvc1', [hvcC(0)]), 1920, 1080))
  const probe = parseMoovBox(moov)
  assert.equal(probe.colorUncertain, false)
  const vm = validateMp4Probe(probe)
  assert.equal(vm?.hdr, false)
})

test('probeMp4：10-bit AV1 无 colr 也标 colorUncertain；有 colr 则采用 colr', () => {
  const noColr = moovBox(
    mvhd(3_900_000_000, 600, 600),
    trakWith(sampleEntry('av01', [av1C(true)]), 1920, 1080),
  )
  assert.equal(parseMoovBox(noColr).colorUncertain, true)
  const withColr = moovBox(
    mvhd(3_900_000_000, 600, 600),
    trakWith(sampleEntry('av01', [av1C(true), colrBox('nclx', 9, 16, 9)]), 1920, 1080),
  )
  const probe = parseMoovBox(withColr)
  assert.equal(probe.colorTransfer, 16)
  assert.equal(probe.colorUncertain, false)
})

test('probeMp4：10-bit H.264 High10 无 colr 也标 colorUncertain', () => {
  const moov = moovBox(mvhd(3_900_000_000, 600, 600), trakWith(sampleEntry('avc1', [avcC(110)]), 1920, 1080))
  assert.equal(parseMoovBox(moov).colorUncertain, true)
})

test('probeMp4：mvhd creation_time=0 明确标记 zero，不是缺失', () => {
  const moov = moovBox(mvhd(0, 600, 600), trakWith(sampleEntry('avc1'), 1920, 1080))
  const probe = parseMoovBox(moov)
  assert.equal(probe.creationTime, null)
  assert.equal(probe.creationTimeKind, 'zero')
  const vm = validateMp4Probe(probe)
  assert.equal(vm?.creationTimeKind, 'zero')
  assert.equal(vm?.creationTime, null)
})

test('probeMp4：rotation 符号统一为 ffprobe 口径（b>0→-90 / b<0→90）', () => {
  assert.equal(
    parseMoovBox(moovBox(mvhd(600, 600, 600), trakWith(sampleEntry('hvc1'), 1744, 1308, -90))).rotation,
    -90,
  )
  assert.equal(
    parseMoovBox(moovBox(mvhd(600, 600, 600), trakWith(sampleEntry('hvc1'), 1744, 1308, 90))).rotation,
    90,
  )
  assert.equal(
    parseMoovBox(moovBox(mvhd(600, 600, 600), trakWith(sampleEntry('hvc1'), 1744, 1308, 180))).rotation,
    180,
  )
})

test('probeMp4：64 位扩展 box、size=0 与顶层坏长度兜底都能处理', async () => {
  // 64 位 box：size=1 + 8 字节长度 + type + body
  const inner = mvhd(3_900_000_000, 600, 600)
  const extendedMoov = Buffer.alloc(16 + inner.length)
  extendedMoov.writeUInt32BE(1, 0)
  extendedMoov.write('moov', 4, 'latin1')
  extendedMoov.writeBigUInt64BE(BigInt(16 + inner.length), 8)
  inner.copy(extendedMoov, 16)
  const parsedExtended = parseMoovBox(extendedMoov)
  assert.equal(parsedExtended.duration, 1)

  // size=0（读到容器结束）的 moov 与 ftyp；probeMp4 走文件路径
  const sizeZeroMoov = Buffer.concat([
    Buffer.from([0, 0, 0, 0]),
    bytes4('moov'),
    mvhd(3_900_000_000, 600, 600),
    trakWith(sampleEntry('avc1'), 1920, 1080),
  ])
  const sizeZeroBody = Buffer.concat([box('ftyp', Buffer.from('qt  ')), sizeZeroMoov])
  // 顶层第一个 box 声明长度超过文件：按 size 遍历会失败，应触发整文件 moov 签名兜底
  const badFtyp = Buffer.from([0x7f, 0xff, 0xff, 0xff, ...bytes4('ftyp'), 0, 0, 0, 0])
  const malformedBody = Buffer.concat([
    badFtyp,
    moovBox(mvhd(3_900_000_000, 600, 600), trakWith(sampleEntry('avc1'), 1280, 720)),
  ])
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mp4-probe-test-'))
  const file = path.join(tmpDir, 'size-zero.mov')
  const malformedFile = path.join(tmpDir, 'bad-top-level.mov')
  try {
    fs.writeFileSync(file, sizeZeroBody)
    fs.writeFileSync(malformedFile, malformedBody)
    assert.equal(parseMoovBox(sizeZeroMoov).width, 1920)
    assert.equal((await probeMp4(file))?.width, 1920)
    const fallback = await probeMp4(malformedFile)
    assert.equal(fallback?.width, 1280)
    assert.equal(fallback?.height, 720)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('probeMp4：真实文件路径返回完整结果；非 MP4 返回 null', async () => {
  const moov = moovBox(
    mvhd(3_900_000_000, 600, 900),
    trakWith(sampleEntry('hvc1', [hvcC(2), colrBox('nclc', 9, 18, 9)]), 1744, 1308, -90),
  )
  const fileBuf = Buffer.concat([box('ftyp', Buffer.from('qt  ')), moov])
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mp4-probe-test-'))
  const file = path.join(tmpDir, 'sample.mov')
  const bad = path.join(tmpDir, 'bad.bin')
  try {
    fs.writeFileSync(file, fileBuf)
    fs.writeFileSync(bad, 'not a video')
    const probe = await probeMp4(file)
    assert.ok(probe)
    assert.equal(probe.width, 1744)
    assert.equal(probe.height, 1308)
    assert.equal(probe.rotation, -90)
    assert.equal(probe.colorTransfer, 18)
    assert.equal(probe.duration, 1.5)
    assert.equal(await probeMp4(bad), null)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('validateMp4Probe：UUID 形态错整文件失败；其余字段越界只置 null', () => {
  assert.ok(validateMp4Probe(validMetaProbe()))
  assert.equal(validateMp4Probe({ ...validMetaProbe(), contentIdentifier: 'not-a-uuid' }), null)
  assert.equal(validateMp4Probe({ ...validMetaProbe(), contentIdentifier: '12345678-1234-1234-1234' }), null)
  assert.equal(
    validateMp4Probe({ ...validMetaProbe(), contentIdentifier: '02DCEE37-674E-45DB-8827-6F9247450Z30' }),
    null,
  )
  assert.equal(
    validateMp4Probe({ ...validMetaProbe(), contentIdentifier: UUID.toLowerCase() })?.contentIdentifier,
    UUID.toLowerCase(),
  )
  assert.equal(validateMp4Probe({ ...validMetaProbe(), contentIdentifier: null })?.contentIdentifier, null)
  assert.equal(validateMp4Probe({ ...validMetaProbe(), width: 0 })?.width, null)
  assert.equal(validateMp4Probe({ ...validMetaProbe(), width: 100000 })?.width, null)
  assert.equal(validateMp4Probe({ ...validMetaProbe(), width: 1 })?.width, 1)
  assert.equal(validateMp4Probe({ ...validMetaProbe(), height: 99999 })?.height, 99999)
  assert.equal(validateMp4Probe({ ...validMetaProbe(), duration: -1 })?.duration, null)
  assert.equal(validateMp4Probe({ ...validMetaProbe(), duration: 0 })?.duration, 0)
  assert.equal(
    validateMp4Probe({ ...validMetaProbe(), creationTime: '1980-01-01T00:00:00.000Z' })?.creationTime,
    null,
  )
  assert.equal(validateMp4Probe({ ...validMetaProbe(), creationTime: null })?.creationTime, null)
  assert.equal(
    validateMp4Probe({ ...validMetaProbe(), creationTime: '2024-09-13T00:40:28.000Z' })?.creationTime,
    '2024-09-13T00:40:28.000Z',
  )
})
