/**
 * 扫描探测段的两个纯判定（L3 复核 / ffprobe 真值闸）。
 *
 * 这两条守的是同一件事的两面：
 *   ① `ffprobeTruth`：ffprobe「读失败」不能当「读到了空值」用；
 *   ② `diffVideoMeta`：真不一致时必须说得出差在哪一项。
 *
 * 背景（2026-12-15 实测，240 个视频抽样）：日志里 `纯 JS 视频解析复核不一致率超过 1%（1/13）`
 * 触发熔断，整轮剩余 1500+ 视频退回 ffprobe。逐个比对后发现那些「不一致」全部是
 * ffprobe 一侧四个字段全 null、纯 JS 一侧尺寸/时长/拍摄时间都对 —— 也就是 ffprobe 超时，
 * 不是解析器错。原因是 `readVideoFullMeta` 吞异常（失败返回全 null 对象），
 * `await ... .catch(() => null)` 里的 catch 永不触发，失败样本被当成真值参与比对。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { diffVideoMeta, ffprobeTruth, hasCompleteFastPathMeta, isFastPathVideoFile } from './probe.js'
import type { VideoFullMeta } from '../metadata/index.js'
import type { VideoMeta } from '../metadata/index.js'

const meta = (patch: Partial<VideoMeta> = {}): VideoMeta => ({
  duration: 4.1,
  width: 3840,
  height: 2160,
  creationTime: '2024-03-07T04:16:39.000Z',
  contentIdentifier: null,
  ...patch,
})

const full = (patch: Partial<VideoFullMeta> = {}): VideoFullMeta => ({
  ...meta(),
  ok: true,
  codec: 'hevc',
  bitRate: 12_000_000,
  hdr: null,
  displayWidth: null,
  displayHeight: null,
  ...patch,
})

test('ffprobeTruth：ok=false（超时/损坏）→ null，不参与不一致计数', () => {
  assert.equal(
    ffprobeTruth(
      full({ ok: false, duration: null, width: null, height: null, creationTime: null, codec: null }),
    ),
    null,
  )
})

test('ffprobeTruth：ok=true 但连尺寸时长都没有（只读到容器壳）→ null', () => {
  // 这种「成功但空」最容易骗过人：它会让纯 JS 的正确尺寸被判成不一致
  assert.equal(ffprobeTruth(full({ duration: null, width: null, height: null })), null)
})

test('ffprobeTruth：ok=true 且有尺寸 → 原样返回，可当基准', () => {
  const m = full()
  assert.equal(ffprobeTruth(m), m)
})

test('diffVideoMeta：四项一致（宽高互换、时长/时间在 ±1s/±1s 内）→ 空数组', () => {
  const js = meta({ width: 2160, height: 3840, duration: 4.116, creationTime: '2024-03-07T04:16:39.000Z' })
  const ff = meta({ width: 3840, height: 2160, duration: 5.0, creationTime: '2024-03-07T04:16:39.800Z' })
  assert.deepEqual(diffVideoMeta(js, ff), [])
})

test('diffVideoMeta：尺寸不同 → 结果里指出尺寸（两侧实际值都在，按排序对呈现）', () => {
  const diff = diffVideoMeta(meta({ width: 1920, height: 1080 }), meta())
  assert.equal(diff.length, 1)
  assert.match(diff[0]!, /尺寸/)
  assert.match(diff[0]!, /1080x1920/)
  assert.match(diff[0]!, /2160x3840/)
})

test('diffVideoMeta：时长差 ≥1s / 实况标识不同 / 拍摄时间超 1s 都要分别报出来', () => {
  assert.match(diffVideoMeta(meta({ duration: 4.1 }), meta({ duration: 9.1 }))[0]!, /时长/)
  assert.match(
    diffVideoMeta(
      meta({ contentIdentifier: null }),
      meta({ contentIdentifier: 'AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE' }),
    )[0]!,
    /实况标识/,
  )
  assert.match(
    diffVideoMeta(
      meta({ creationTime: '2024-03-07T04:16:39.000Z' }),
      meta({ creationTime: '2024-03-07T04:20:39.000Z' }),
    )[0]!,
    /拍摄时间/,
  )
})

test('diffVideoMeta：一侧有值另一侧为空（解析漏读）→ 报出来而不是当一致', () => {
  const diff = diffVideoMeta(meta({ width: null, height: null }), meta())
  assert.equal(diff.length, 1)
  assert.match(diff[0]!, /尺寸 空 vs 2160x3840/)
})

test('diffVideoMeta：ffprobe 有 Frame Cropping 时，tkhd 写编码尺寸或裁后显示尺寸都算一致', () => {
  // 真实样本：tkhd 可能写 1744x1308（裁后），也可能写 1920x1440（编码尺寸）
  const ff = meta({ width: 1920, height: 1440 })
  const truth = { ...ff, displayWidth: 1744, displayHeight: 1308 }
  assert.deepEqual(diffVideoMeta(meta({ width: 1744, height: 1308 }), truth), [])
  assert.deepEqual(diffVideoMeta(meta({ width: 1920, height: 1440 }), truth), [])
  // 无裁剪信息时仍按编码尺寸比，发现差异
  assert.match(diffVideoMeta(meta({ width: 1744, height: 1308 }), ff)[0]!, /尺寸/)
})

test('diffVideoMeta：Apple 拍摄时间漏读/不同要报出来，时区偏移写法等价不误报', () => {
  const a = meta({ appleCreationDate: '2026-12-24T10:20:30+0800' })
  const b = meta({ appleCreationDate: '2026-12-24T02:20:30.000Z' })
  assert.deepEqual(diffVideoMeta(a, b), [])
  const missing = meta({ appleCreationDate: null })
  const diff = diffVideoMeta(missing, a)
  assert.equal(diff.length, 1)
  assert.match(diff[0]!, /Apple 拍摄时间/)
})

test('diffVideoMeta：HDR 结论相反要报出来，一侧未知不误报', () => {
  const sdr = meta({ hdr: false })
  const hdr = meta({ hdr: true })
  const unknown = meta({ hdr: null })
  assert.match(diffVideoMeta(sdr, hdr).join('；'), /HDR/)
  assert.deepEqual(diffVideoMeta(unknown, hdr), [])
})

test('isFastPathVideoFile：MP4/MOV/M4V 默认走纯 JS（大小写不敏感），其他格式走 ffprobe', () => {
  assert.equal(isFastPathVideoFile('IMG_0001.MOV'), true)
  assert.equal(isFastPathVideoFile('clip.mp4'), true)
  assert.equal(isFastPathVideoFile('clip.M4V'), true)
  assert.equal(isFastPathVideoFile('clip.mov'), true)
  assert.equal(isFastPathVideoFile('clip.mkv'), false)
  assert.equal(isFastPathVideoFile('clip.avi'), false)
  assert.equal(isFastPathVideoFile('clip.webm'), false)
  assert.equal(isFastPathVideoFile('noext'), false)
  assert.equal(isFastPathVideoFile('.mp4'), false, '只有扩展名不算文件')
})

test('hasCompleteFastPathMeta：宽高/时长/拍摄时间缺一项就必须回退 ffprobe', () => {
  assert.equal(hasCompleteFastPathMeta(meta()), true)
  assert.equal(hasCompleteFastPathMeta(meta({ width: null })), false)
  assert.equal(hasCompleteFastPathMeta(meta({ height: null })), false)
  assert.equal(hasCompleteFastPathMeta(meta({ duration: null })), false)
  assert.equal(hasCompleteFastPathMeta(meta({ creationTime: null })), false)
  // mvhd 明确写 0（ffprobe 也读不到拍摄时间）是文件真实状态，不算残缺
  assert.equal(hasCompleteFastPathMeta(meta({ creationTime: null, creationTimeKind: 'zero' })), true)
  // 普通视频没有实况 UUID 是正常情况，不触发回退
  assert.equal(hasCompleteFastPathMeta(meta({ contentIdentifier: null })), true)
})
