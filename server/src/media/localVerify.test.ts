/**
 * 本机副本校验的单测。
 *
 * 这一组用例守的是全项目最要命的一条链路：**「本机有一份」是删云端的唯一前提**。
 * 三例分别对应三种「本机那份其实不可信」的现实情况（盘没挂载 / 文件被截断 /
 * 扫描后被改写），任何一例漏判，后果都是云端与本地同时失去这份照片。
 *
 * 全部用注入的 stat 模拟，不碰磁盘：判据是纯函数，就该能独立断言。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { verifyLocalFile } from './localVerify.js'

/** 造一个够用的 Stats（只实现被读到的字段） */
function stat(over: { size?: number; mtimeMs?: number; isFile?: boolean } = {}): fs.Stats {
  const isFile = over.isFile ?? true
  return {
    size: over.size ?? 1000,
    mtimeMs: over.mtimeMs ?? 1_700_000_000_000,
    isFile: () => isFile,
  } as fs.Stats
}

test('文件在、大小与 mtime 都一致 → ok', () => {
  const v = verifyLocalFile(
    { absPath: '/lib/icloud/a.HEIC', size: 1000, mtime: 1_700_000_000_000 },
    () => stat(),
  )
  assert.equal(v.ok, true)
})

test('文件不存在（照片盘没挂载）→ 不可信', () => {
  const v = verifyLocalFile({ absPath: '/mnt/gone/a.HEIC', size: 1000, mtime: 1 }, () => {
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
  })
  assert.equal(v.ok, false)
  assert.match(v.ok === false ? v.reason : '', /不存在/)
})

test('大小不符（被截断或换成同名的另一份）→ 不可信', () => {
  const v = verifyLocalFile({ absPath: '/lib/a.HEIC', size: 1000, mtime: 5 }, () => stat({ size: 999 }))
  assert.equal(v.ok, false)
  assert.match(v.ok === false ? v.reason : '', /大小已变/)
})

test('mtime 漂移（扫描后被别的软件改写）→ 不可信', () => {
  const v = verifyLocalFile({ absPath: '/lib/a.HEIC', size: 1000, mtime: 5 }, () =>
    stat({ mtimeMs: 90_000 }),
  )
  assert.equal(v.ok, false)
  assert.match(v.ok === false ? v.reason : '', /修改过/)
})

test('mtime 差 1ms 视为一致（Windows 时间戳按 100ns 进位）', () => {
  const v = verifyLocalFile({ absPath: '/lib/a.HEIC', size: 1000, mtime: 1000 }, () =>
    stat({ mtimeMs: 1001 }),
  )
  assert.equal(v.ok, true)
})

test('索引没记 mtime（null）→ 只校验存在与大小，不因缺字段卡死', () => {
  const v = verifyLocalFile({ absPath: '/lib/a.HEIC', size: 1000, mtime: null }, () =>
    stat({ mtimeMs: 12345 }),
  )
  assert.equal(v.ok, true)
})

test('路径被目录占了 → 不可信（size 比较在这里没有意义）', () => {
  const v = verifyLocalFile({ absPath: '/lib/a.HEIC', size: 1000 }, () => stat({ isFile: false }))
  assert.equal(v.ok, false)
  assert.match(v.ok === false ? v.reason : '', /不是文件/)
})
