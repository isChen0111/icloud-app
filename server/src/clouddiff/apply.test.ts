/**
 * 清理（直接删除）的判定测试
 *
 * 这里定的是「哪些本地文件会被真的 unlink 掉」，每一条都不能错：
 *   ① 实况照片的配对视频大小天然与主图不同，不能因此判「文件已变化」
 *      —— 以前正是这条把全部实况照片挡在清理之外，功能一次都没成功过
 *   ② 主图 size/mtime 与报告不一致 = 文件被换过 → 跳过，绝不删
 *   ③ 主图已不存在 = 上次删了一半 / 用户手动删过 → 视为完成，DB 行照删
 *   ④ 主图删不掉（被占用）→ 失败，连配对视频都不碰
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { removeAssetFiles, type DeleteIo } from './index.js'

const ROOT = 'C:/lib'
const MAIN = '2024/09/01/IMG_1.HEIC'
const LIVE = '2024/09/01/IMG_1_HEVC.MOV'
const ITEM = { size: 100, mtime: 1700000000000 }

function errno(code: string): NodeJS.ErrnoException {
  const e = new Error(code) as NodeJS.ErrnoException
  e.code = code
  return e
}

/** 内存文件系统：`errors` 里登记的文件名在 stat/unlink 时抛对应 errno */
function fakeIo(
  files: Record<string, { size: number; mtimeMs: number }>,
  errors: Record<string, string> = {},
): { io: DeleteIo; removed: string[] } {
  const removed: string[] = []
  const nameOf = (abs: string): string => path.basename(abs.replace(/\\/g, '/'))
  const io: DeleteIo = {
    stat: (abs) => {
      const name = nameOf(abs)
      if (errors[name]) throw errno(errors[name])
      const hit = files[name]
      if (!hit) throw errno('ENOENT')
      return hit
    },
    unlink: (abs) => {
      const name = nameOf(abs)
      if (errors[name]) throw errno(errors[name])
      removed.push(name)
    },
  }
  return { io, removed }
}

test('实况照片：配对视频大小与主图不同，也要一起删掉', () => {
  const { io, removed } = fakeIo({
    'IMG_1.HEIC': { size: 100, mtimeMs: 1700000000000 },
    'IMG_1_HEVC.MOV': { size: 900, mtimeMs: 1700000000900 },
  })
  const verdict = removeAssetFiles(ROOT, ITEM, { main: MAIN, live: LIVE }, io)
  assert.equal(verdict.kind, 'deleted')
  assert.deepEqual(removed, ['IMG_1.HEIC', 'IMG_1_HEVC.MOV'], '主图与配对视频都要真的删掉')
})

test('普通照片：没有配对视频，删主图即可', () => {
  const { io, removed } = fakeIo({ 'IMG_1.HEIC': { size: 100, mtimeMs: 1700000000000 } })
  assert.equal(removeAssetFiles(ROOT, ITEM, { main: MAIN, live: null }, io).kind, 'deleted')
  assert.deepEqual(removed, ['IMG_1.HEIC'])
})

test('主图大小变了 → 跳过，一个文件都不删', () => {
  const { io, removed } = fakeIo({
    'IMG_1.HEIC': { size: 123, mtimeMs: 1700000000000 },
    'IMG_1_HEVC.MOV': { size: 900, mtimeMs: 1700000000900 },
  })
  assert.equal(removeAssetFiles(ROOT, ITEM, { main: MAIN, live: LIVE }, io).kind, 'skipped')
  assert.deepEqual(removed, [])
})

test('主图 mtime 变了 → 跳过（报告过期，不能删「已经不是当初那一份」）', () => {
  const { io, removed } = fakeIo({ 'IMG_1.HEIC': { size: 100, mtimeMs: 1700000000001 } })
  assert.equal(removeAssetFiles(ROOT, ITEM, { main: MAIN, live: null }, io).kind, 'skipped')
  assert.deepEqual(removed, [])
})

test('主图已经不在 → gone（DB 行照删，不算失败）', () => {
  const { io, removed } = fakeIo({})
  assert.equal(removeAssetFiles(ROOT, ITEM, { main: MAIN, live: null }, io).kind, 'gone')
  assert.deepEqual(removed, [])
})

test('主图被占用（EPERM）→ 失败，配对视频都不碰', () => {
  const { io, removed } = fakeIo(
    { 'IMG_1.HEIC': { size: 100, mtimeMs: 1700000000000 } },
    { 'IMG_1.HEIC': 'EPERM' },
  )
  const verdict = removeAssetFiles(ROOT, ITEM, { main: MAIN, live: LIVE }, io)
  assert.equal(verdict.kind, 'failed')
  assert.equal(verdict.kind === 'failed' && verdict.code, 'EPERM')
  assert.deepEqual(removed, [])
})

test('主图删成功、配对视频被占用 → partial（DB 行仍删，留下孤儿视频）', () => {
  const { io, removed } = fakeIo(
    { 'IMG_1.HEIC': { size: 100, mtimeMs: 1700000000000 } },
    { 'IMG_1_HEVC.MOV': 'EBUSY' },
  )
  const verdict = removeAssetFiles(ROOT, ITEM, { main: MAIN, live: LIVE }, io)
  assert.equal(verdict.kind, 'partial')
  assert.equal(verdict.kind === 'partial' && verdict.code, 'EBUSY')
  assert.deepEqual(removed, ['IMG_1.HEIC'], '主图已经删掉了，不该回滚')
})

test('路径越出库根 → 拒绝，绝不删库外文件', () => {
  const { io, removed } = fakeIo({ 'evil.txt': { size: 1, mtimeMs: 1 } })
  const verdict = removeAssetFiles(ROOT, ITEM, { main: '../../evil.txt', live: null }, io)
  assert.equal(verdict.kind, 'failed')
  assert.equal(verdict.kind === 'failed' && verdict.code, 'INVALID_PATH')
  assert.deepEqual(removed, [])
})
