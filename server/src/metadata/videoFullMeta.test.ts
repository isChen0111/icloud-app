/**
 * `readVideoFullMeta` 的 `ok` 契约。
 *
 * 这个函数**从不抛错**（信息面板不能因为一个坏文件就 500），所以「读失败」只能靠
 * `ok: false` 表达。扫描的 L3 复核正是漏看了这一点：它把「失败的全 null 对象」
 * 当成「读到的空值」跟纯 JS 结果比对，于是一次 ffprobe 超时就被记成一次解析不一致，
 * 触发熔断把整轮剩余视频退回那条正在超时的慢路径（2026-12-15 日志里的
 * `复核不一致率超过 1%（1/13）` 就是这么来的）。
 *
 * 这里把三条边界钉住：读不到（不存在）→ ok:false；不是媒体文件 → ok:false；
 * 真视频 → ok:true 且字段有值。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { normalizeFfprobeTagText, readVideoFullMeta } from './index.js'

/** 本机实况样本目录（存在才跑真视频那条，仓库里没有这些文件） */
const SAMPLE_ROOT = 'F:/Agent Program/icloud-app-agent/TestPhotoLib/live-samples'

test('normalizeFfprobeTagText：分号拼接多值取第一个非空段，空值归 null', () => {
  assert.equal(
    normalizeFfprobeTagText('2026-02-25T09:26:03.000000Z;2026-02-25T09:26:03Z'),
    '2026-02-25T09:26:03.000000Z',
  )
  assert.equal(normalizeFfprobeTagText(' ; 2024-01-02T03:04:05Z ; '), '2024-01-02T03:04:05Z')
  assert.equal(normalizeFfprobeTagText(''), null)
  assert.equal(normalizeFfprobeTagText(undefined), null)
})

test('readVideoFullMeta：路径不存在 → ok=false 且字段全 null，不抛错', async () => {
  const m = await readVideoFullMeta(path.join(os.tmpdir(), 'no-such-video-for-sure.mp4'))
  assert.equal(m.ok, false)
  assert.equal(m.duration, null)
  assert.equal(m.width, null)
  assert.equal(m.height, null)
  assert.equal(m.creationTime, null)
  assert.equal(m.contentIdentifier, null)
  assert.equal(m.hdr, null)
  assert.equal(m.displayWidth, null)
  assert.equal(m.displayHeight, null)
})

test('readVideoFullMeta：不是媒体文件 → ok=false（同一句「读不到」，不冒险采信空值）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'video-full-meta-'))
  try {
    const notMedia = path.join(dir, 'notes.MOV')
    fs.writeFileSync(notMedia, 'this is definitely not an ISO BMFF container')
    const m = await readVideoFullMeta(notMedia)
    assert.equal(m.ok, false)
    assert.equal(m.width, null)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('readVideoFullMeta：真视频 → ok=true 且尺寸/时长有值', async (t) => {
  const mov = `${SAMPLE_ROOT}/2018/02/03/IMG_0006_HEVC.MOV`
  if (!fs.existsSync(mov)) return t.skip('本机无实况样本')

  const m = await readVideoFullMeta(mov)
  assert.equal(m.ok, true)
  assert.ok(m.width && m.width > 0, '宽度应解析成功')
  assert.ok(m.duration && m.duration > 0, '时长应解析成功')
  assert.ok(m.codec, '编码应解析成功')
})
