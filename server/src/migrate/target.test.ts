/**
 * 视频迁移：目标占用判定单测
 *
 * 这是「一条视频能不能迁」的最后一道判定，四种输入都要有名字对得上的用例：
 * 目标不存在 / 同大小同 mtime / 同大小不同 mtime（恢复后重下的那份）/ 大小不同。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { classifyTarget } from './target.js'

const SIZE = 336_300_000
const MTIME = 1_700_000_000_000

test('目标不存在 → ok', () => {
  assert.deepEqual(classifyTarget(null, SIZE, MTIME), { kind: 'ok' })
})

test('同名同大小同 mtime → 同一份（就是当初迁走的那份）', () => {
  const v = classifyTarget({ size: SIZE, mtimeMs: MTIME }, SIZE, MTIME)
  assert.equal(v.kind, 'target-exists-same')
  assert.match(v.detail ?? '', /当初迁走的那份/)
})

test('1ms 内的 mtime 差异仍算同一份（Windows 进位误差）', () => {
  const v = classifyTarget({ size: SIZE, mtimeMs: MTIME + 1 }, SIZE, MTIME)
  assert.equal(v.kind, 'target-exists-same')
  assert.match(v.detail ?? '', /当初迁走的那份/)
})

test('同名同大小但 mtime 差得多 → 仍是「已存在」，只在原因里说明（恢复后重下的那份）', () => {
  const v = classifyTarget({ size: SIZE, mtimeMs: MTIME + 5 * 60_000 }, SIZE, MTIME)
  assert.equal(v.kind, 'target-exists-same', '不能因为时间戳不同就判成「内容不同」')
  assert.match(v.detail ?? '', /时间戳不同/)
  assert.match(v.detail ?? '', /重新下载/)
})

test('源 mtime 未知（DB 里为 null）时按同大小判同一份', () => {
  const v = classifyTarget({ size: SIZE, mtimeMs: MTIME }, SIZE, null)
  assert.equal(v.kind, 'target-exists-same')
})

test('同名但大小不同 → 冲突，绝不覆盖', () => {
  const v = classifyTarget({ size: SIZE - 1, mtimeMs: MTIME }, SIZE, MTIME)
  assert.equal(v.kind, 'target-exists-diff')
  assert.match(v.detail ?? '', /大小不同/)
  assert.match(v.detail ?? '', /不改名/)
})
