/**
 * 详情大图缓存治理单测
 *
 * 只测纯 IO 逻辑（不碰 DB / 路由）：淘汰判据是 mtime，任何一条判错都会造成
 * 「用户天天看的照片被删了还得重新解码」或者「该清的永远不清」。
 */
import { testInLibrary as test } from '../test-utils/libraryScope.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { cleanupDetailCache, detailCacheStats, detailCacheDir, touchDetailCache } from './detailCache.js'

const DAY = 24 * 60 * 60 * 1000

function tempCache(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'detail-cache-'))
}

/** 造一个 detail 缓存文件，并把 mtime 设成「若干天前」 */
function makeFile(cacheDir: string, id: number, daysAgo: number, size = 1024): string {
  const dir = detailCacheDir(cacheDir)
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `${id}.webp`)
  fs.writeFileSync(file, Buffer.alloc(size, 1))
  const when = new Date(Date.now() - daysAgo * DAY)
  fs.utimesSync(file, when, when)
  return file
}

test('统计只认 <数字>.webp，目录不存在时返回 0 而不是抛错', () => {
  const cacheDir = tempCache()
  assert.deepEqual(detailCacheStats(cacheDir).count, 0)

  makeFile(cacheDir, 1, 0, 100)
  makeFile(cacheDir, 2, 5, 200)
  // 非缓存文件（.tmp 残留、别的扩展名）不能算进去
  const dir = detailCacheDir(cacheDir)
  fs.writeFileSync(path.join(dir, '3.webp.tmp'), Buffer.alloc(50))
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'x')

  const stats = detailCacheStats(cacheDir)
  assert.equal(stats.count, 2)
  assert.equal(stats.bytes, 300)
})

test('只删超过保留期的，边界内的一律保留', () => {
  const cacheDir = tempCache()
  makeFile(cacheDir, 1, 10) // 10 天：保留
  makeFile(cacheDir, 2, 89) // 89 天：保留
  makeFile(cacheDir, 3, 91, 2048) // 91 天：删除
  makeFile(cacheDir, 4, 400, 4096) // 400 天：删除

  const res = cleanupDetailCache({ retainDays: 90, cacheDir })
  assert.equal(res.removed, 2)
  assert.equal(res.freedBytes, 2048 + 4096)
  assert.equal(res.failed, 0)

  const left = fs.readdirSync(detailCacheDir(cacheDir)).sort()
  assert.deepEqual(left, ['1.webp', '2.webp'])
  assert.equal(detailCacheStats(cacheDir).count, 2)
})

test('retainDays=0 表示「关闭」，不是「全删」', () => {
  const cacheDir = tempCache()
  makeFile(cacheDir, 1, 1000)
  const res = cleanupDetailCache({ retainDays: 0, cacheDir })
  assert.equal(res.removed, 0)
  assert.equal(detailCacheStats(cacheDir).count, 1)
})

test('0 字节坏缓存不计入统计，也不报为清理失败', () => {
  const cacheDir = tempCache()
  makeFile(cacheDir, 7, 200, 0)
  assert.equal(detailCacheStats(cacheDir).count, 0)
  const res = cleanupDetailCache({ retainDays: 30, cacheDir })
  assert.equal(res.removed, 0)
  assert.equal(res.failed, 0)
})

test('touchDetailCache：刷新 mtime，让刚打开过的图逃过淘汰', () => {
  const cacheDir = tempCache()
  const file = makeFile(cacheDir, 9, 200)

  // 200 天没动过：本来会被删
  touchDetailCache(file)
  const res = cleanupDetailCache({ retainDays: 90, cacheDir })
  assert.equal(res.removed, 0)
  assert.ok(fs.existsSync(file))

  const age = (Date.now() - fs.statSync(file).mtimeMs) / DAY
  assert.ok(age < 1, `mtime 应已刷新到今天，实际 ${age.toFixed(2)} 天`)
})

test('touchDetailCache：一小时内的重复命中不写盘', () => {
  // 场景是真的：详情页会连着请求同一张图（预加载 + <img>），每次都 utimes 就是白写盘。
  const cacheDir = tempCache()
  const file = makeFile(cacheDir, 5, 0)
  const before = fs.statSync(file).mtimeMs
  touchDetailCache(file)
  assert.equal(fs.statSync(file).mtimeMs, before, '刚生成/刚刷过的图不该被反复 utimes')
})

test('touchDetailCache：文件不存在时静默返回（并发删除）', () => {
  const cacheDir = tempCache()
  assert.doesNotThrow(() => touchDetailCache(path.join(detailCacheDir(cacheDir), '404.webp')))
})
test('retainDays=1（「全部清理」用的窗口）：今天打开过的留着，更早的全删', () => {
  // 这条锁的是后端 POST /thumb-cache/detail/cleanup {all:true} 的语义：
  // 0 天在 cleanupDetailCache 里表示「不做事」（防配置手误清光），所以全部清理
  // 走的是 1 天窗口。今天刚看过的图不该被顺手删掉，否则用户刚关掉的详情页
  // 再打开又要等一次解码。
  const cacheDir = tempCache()
  const fresh = makeFile(cacheDir, 1, 0)
  const yesterday = makeFile(cacheDir, 2, 3)
  const old = makeFile(cacheDir, 3, 120)

  const res = cleanupDetailCache({ retainDays: 1, cacheDir })
  assert.equal(res.removed, 2)
  assert.ok(fs.existsSync(fresh), '今天打开过的应保留')
  assert.ok(!fs.existsSync(yesterday), '3 天前的应被清理')
  assert.ok(!fs.existsSync(old), '120 天前的应被清理')
  assert.equal(detailCacheStats(cacheDir).count, 1)
})
