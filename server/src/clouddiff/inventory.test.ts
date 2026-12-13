/**
 * 云端对齐检查：清单行解析单测
 *
 * icloudpd 打印的是「完整目标路径」，必须归一到探针目录内的相对路径才能和本地比对。
 * 这里覆盖 Windows 的大小写/正反斜杠、越界路径、日志行、带引号的路径。
 * 不在这里起真实进程（那需要账号与网络），进程行为由 code/超时分支兜底。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { toRelFromProbe } from './inventory.js'

const PROBE = 'F:\\app\\server\\cache\\lib1\\cloud-probe\\20261205-173000-abcd'

test('探针目录内的绝对路径 → 相对路径（正斜杠）', () => {
  assert.equal(toRelFromProbe(PROBE, `${PROBE}\\2026\\08\\14\\IMG_4821.HEIC`), '2026/08/14/IMG_4821.HEIC')
})

test('正斜杠 / 大小写差异也能归一（icloudpd 输出风格可能变）', () => {
  assert.equal(
    toRelFromProbe(
      PROBE,
      'f:/app/server/cache/lib1/cloud-probe/20261205-173000-abcd/2026/08/14/IMG_4821.HEIC',
    ),
    '2026/08/14/IMG_4821.HEIC',
  )
})

test('带引号的路径会先剥引号', () => {
  assert.equal(toRelFromProbe(PROBE, `"${PROBE}\\2026\\08\\14\\A.HEIC"`), '2026/08/14/A.HEIC')
})

test('探针目录之外的路径 → null（越界不能当成清单项）', () => {
  assert.equal(toRelFromProbe(PROBE, 'F:\\app\\server\\cache\\lib1\\icloud\\2026\\08\\14\\A.HEIC'), null)
  assert.equal(toRelFromProbe(PROBE, 'C:\\Windows\\System32\\drivers\\etc\\hosts'), null)
})

test('探针目录本身、空行、日志行 → null', () => {
  assert.equal(toRelFromProbe(PROBE, PROBE), null)
  assert.equal(toRelFromProbe(PROBE, '   '), null)
  assert.equal(toRelFromProbe(PROBE, 'INFO: Looking up current libraries'), null)
})
