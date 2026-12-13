/**
 * #5 L1 自洽校验（validateProbe）的单元测试。
 *
 * 只测纯函数，不 spawn ffprobe。parser 本身（probeMp4）的正确性由一次性全量对照脚本
 * 对库内全部视频与 ffprobe 逐项核对（脚本不入库），这里守住「越界如何处置」的边界。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { isHdrTransfer, readColorTransfer, validateProbe, type Mp4Probe } from './mp4Probe.js'

const UUID = '02DCEE37-674E-45DB-8827-6F9247450230'

function base(): Mp4Probe {
  return {
    contentIdentifier: UUID,
    duration: 3.5,
    width: 1920,
    height: 1080,
    creationTime: '2024-09-13T00:40:28.000Z',
    rotation: 0,
    colorTransfer: null,
  }
}

/** 造一个含 colr box 的缓冲区：box 头(8) + 色彩类型(4) + primaries(2) + transfer(2) + matrix(2) + 全范围(1) */
function makeColr(kind: string, primaries: number, transfer: number, matrix: number): Buffer {
  // nclc（QuickTime 版）没有 full_range 字节，长度少 1
  const body = Buffer.alloc(kind === 'nclc' ? 10 : 11)
  body.write(kind, 0, 'latin1')
  body.writeUInt16BE(primaries, 4)
  body.writeUInt16BE(transfer, 6)
  body.writeUInt16BE(matrix, 8)
  const head = Buffer.alloc(8)
  head.writeUInt32BE(8 + body.length, 0)
  head.write('colr', 4, 'latin1')
  return Buffer.concat([head, body])
}

test('readColorTransfer：nclx 取出 transfer（HLG=18 / bt709=1）', () => {
  assert.equal(readColorTransfer(makeColr('nclx', 9, 18, 9), 0, 19), 18)
  assert.equal(readColorTransfer(makeColr('nclx', 1, 1, 1), 0, 19), 1)
})

test('readColorTransfer：iOS .MOV 写的 nclc 同样能取（HLG=18）', () => {
  // 回归用例（2026-12-04）：iPhone 的 .MOV 用 QuickTime 版 nclc，只认 nclx 会漏掉全部手机视频
  const buf = makeColr('nclc', 9, 18, 9)
  assert.equal(readColorTransfer(buf, 0, buf.length), 18)
})

test('readColorTransfer：ICC 剖面（rICC/prof）与无 colr 一律 null', () => {
  // iPhone 偶尔写 rICC，没有数值三元组可用，只能当 SDR 处理
  assert.equal(readColorTransfer(makeColr('rICC', 0, 0, 0), 0, 19), null)
  assert.equal(readColorTransfer(Buffer.alloc(32), 0, 32), null)
  // 长度不够的残缺 colr
  assert.equal(readColorTransfer(makeColr('nclx', 9, 18, 9).subarray(0, 16), 0, 16), null)
})

test('isHdrTransfer：只认 PQ(16) 与 HLG(18)', () => {
  assert.equal(isHdrTransfer(16), true)
  assert.equal(isHdrTransfer(18), true)
  assert.equal(isHdrTransfer(1), false)
  assert.equal(isHdrTransfer(14), false)
  assert.equal(isHdrTransfer(null), false)
})

test('validateProbe：合法结果原样通过', () => {
  const vm = validateProbe(base())
  assert.ok(vm)
  assert.equal(vm.contentIdentifier, UUID)
  assert.equal(vm.duration, 3.5)
  assert.equal(vm.width, 1920)
  assert.equal(vm.height, 1080)
  assert.equal(vm.creationTime, '2024-09-13T00:40:28.000Z')
})

test('validateProbe：UUID 非 null 但形态错 → 整文件判失败（null）', () => {
  assert.equal(validateProbe({ ...base(), contentIdentifier: 'not-a-uuid' }), null)
  // 段数不足
  assert.equal(validateProbe({ ...base(), contentIdentifier: '12345678-1234-1234-1234' }), null)
  // 含非十六进制字符
  assert.equal(validateProbe({ ...base(), contentIdentifier: '02DCEE37-674E-45DB-8827-6F9247450Z30' }), null)
  // 小写也合法，不应误判
  assert.equal(
    validateProbe({ ...base(), contentIdentifier: UUID.toLowerCase() })?.contentIdentifier,
    UUID.toLowerCase(),
  )
})

test('validateProbe：UUID 为 null 是合法结果（独立视频无实况标识）', () => {
  const vm = validateProbe({ ...base(), contentIdentifier: null })
  assert.ok(vm)
  assert.equal(vm.contentIdentifier, null)
})

test('validateProbe：宽高越界置 null，不整文件判失败', () => {
  assert.equal(validateProbe({ ...base(), width: 0 })!.width, null)
  assert.equal(validateProbe({ ...base(), width: -1 })!.width, null)
  assert.equal(validateProbe({ ...base(), width: 100000 })!.width, null)
  assert.equal(validateProbe({ ...base(), height: 0 })!.height, null)
  // 合法值不丢
  assert.equal(validateProbe({ ...base(), width: 1 })!.width, 1)
  assert.equal(validateProbe({ ...base(), height: 99999 })!.height, 99999)
})

test('validateProbe：时长越界置 null', () => {
  assert.equal(validateProbe({ ...base(), duration: -1 })!.duration, null)
  assert.equal(validateProbe({ ...base(), duration: 24 * 3600 + 0.001 })!.duration, null)
  // 边界 0 是合法值
  assert.equal(validateProbe({ ...base(), duration: 0 })!.duration, 0)
})

test('validateProbe：拍摄时间年份越界或缺失置 null', () => {
  assert.equal(validateProbe({ ...base(), creationTime: '1980-01-01T00:00:00.000Z' })!.creationTime, null)
  assert.equal(validateProbe({ ...base(), creationTime: null })!.creationTime, null)
  // 合法年份保留
  assert.equal(
    validateProbe({ ...base(), creationTime: '2024-09-13T00:40:28.000Z' })!.creationTime,
    '2024-09-13T00:40:28.000Z',
  )
})
