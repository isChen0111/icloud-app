/**
 * 视频迁移：台账单测
 *
 * 台账是「云端已删」的唯一证据，必须保证：
 *   ① 断电/重开进程后还能读出「哪些已搬、哪些云端已删但没搬」；
 *   ② 「已处理」只影响提醒，不改任何资产口径；
 *   ③ 坏文件（半截 JSON）不会让整个功能不可用。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { testInLibrary as test, overridePathsForTest } from '../test-utils/libraryScope.js'
import type { MigrateBatch, MigrateLedgerEntry } from './types.js'
import {
  collectMoveFixups,
  collectMovedIds,
  getFixups,
  getLedgerSnapshot,
  getMovedIds,
  listBatches,
  listFixups,
  newBatchId,
  readBatch,
  summarizeLedger,
  writeBatch,
} from './store.js'

/** 每个用例一个干净缓存目录（store 的路径全部从 libraryPaths().cacheDir 派生） */
function useTempCache(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-store-'))
  overridePathsForTest({ cacheDir: dir })
  return dir
}

function entry(over: Partial<MigrateLedgerEntry> = {}): MigrateLedgerEntry {
  return {
    id: over.id ?? 1,
    filename: over.filename ?? 'IMG_4821.MOV',
    size: over.size ?? 336_300_000,
    dateTaken: over.dateTaken ?? '2026-11-18T14:22:31+08:00',
    fromPath: over.fromPath ?? 'icloud/2026/11/18/IMG_4821.MOV',
    toPath: over.toPath ?? 'import/2026/11/18/IMG_4821.MOV',
    cloudDeleted: over.cloudDeleted ?? true,
    status: over.status ?? 'moved',
    error: over.error,
    at: over.at ?? new Date().toISOString(),
  }
}

function batch(entries: MigrateLedgerEntry[]): MigrateBatch {
  return {
    batchId: newBatchId(),
    libraryId: 1,
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    ackAt: null,
    entries,
  }
}

test('批次 id 形态可校验（会拼进文件名）', () => {
  const id = newBatchId()
  assert.match(id, /^\d{8}-\d{6}-[a-z0-9]{4}$/)
  assert.equal(readBatch('../../etc/passwd'), null)
})

test('写入后能原样读回；汇总只算 moved', () => {
  useTempCache()
  writeBatch(
    batch([
      entry({ id: 1, status: 'moved' }),
      entry({ id: 2, status: 'moved', size: 100 }),
      entry({ id: 3, status: 'failed', cloudDeleted: false }),
    ]),
  )
  const [b] = listBatches()
  assert.equal(b.entries.length, 3)
  const sum = summarizeLedger()
  assert.equal(sum.movedCount, 2)
  assert.equal(sum.movedBytes, 336_300_000 + 100)
  // 失败的没有删云端，不算进「已删待确认」
  assert.equal(sum.cloudDeletedCount, 2)
  assert.equal(sum.stuckCount, 0)
})

test('「云端已删但没搬成」必须被单独数出来，并进入补做表', () => {
  useTempCache()
  writeBatch(
    batch([
      entry({ id: 10, status: 'failed', cloudDeleted: true, error: '写入导入目录失败' }),
      entry({ id: 11, status: 'moved' }),
    ]),
  )
  const sum = summarizeLedger()
  assert.equal(sum.movedCount, 1)
  assert.equal(sum.stuckCount, 1)
  assert.equal(sum.cloudDeletedCount, 2)

  const fixups = collectMoveFixups()
  assert.deepEqual([...fixups.keys()], [10])
  assert.equal(fixups.get(10)?.toPath, 'import/2026/11/18/IMG_4821.MOV')
  // 补做表只收「云端已删」，已成功的不能再进
  assert.deepEqual([...collectMovedIds()], [11])
})

test('坏台账文件不影响其他批次（半截 JSON 直接跳过）', () => {
  const dir = useTempCache()
  writeBatch(batch([entry({ id: 1 })]))
  const bad = path.join(dir, 'migrate-batches', `${newBatchId()}.json`)
  fs.writeFileSync(bad, '{"batchId": "x", "entries": [', 'utf8')
  assert.equal(listBatches().length, 1)
  assert.equal(summarizeLedger().movedCount, 1)
})

test('目录不存在时返回空而不是抛错（首次使用）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-empty-'))
  overridePathsForTest({ cacheDir: path.join(dir, 'not-created-yet') })
  assert.deepEqual(listBatches(), [])
  assert.equal(summarizeLedger().movedCount, 0)
})

test('getMovedIds：缓存按目录隔离，写台账后立刻失效', () => {
  // 照片墙每滚一页都会问一次「这条是不是迁出来的」，读盘必须被缓存掉；
  // 但迁移刚写完台账时缓存不失效，页面就会一直显示「仅本机」。
  const dirA = useTempCache()
  assert.deepEqual([...getMovedIds()], [])

  writeBatch(batch([entry({ id: 21, status: 'moved' })]))
  assert.deepEqual([...getMovedIds()], [21])

  // 同一目录再写一批：缓存必须被 writeBatch 置空，否则新条目看不到
  writeBatch(batch([entry({ id: 22, status: 'moved' })]))
  assert.deepEqual(
    [...getMovedIds()].sort((a, b) => a - b),
    [21, 22],
  )

  // 换库（cacheDir 变）→ 缓存不能串到新库
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-other-'))
  overridePathsForTest({ cacheDir: dirB })
  assert.deepEqual([...getMovedIds()], [])

  // 切回 A：重新读盘，仍是 A 的台账
  overridePathsForTest({ cacheDir: dirA })
  assert.deepEqual(
    [...getMovedIds()].sort((a, b) => a - b),
    [21, 22],
  )
})

test('getFixups：与 getMovedIds 同源的缓存，写台账与切库都会失效', () => {
  // 候选列表每换一次筛选都会读它（给「待补搬」打标签），台账目录可能上百个批次，
  // 所以必须缓存；但刚补搬成功的条目如果不失效，界面会一直挂着红色的「待补搬」。
  useTempCache()
  assert.equal(getFixups().size, 0)

  writeBatch(batch([entry({ id: 31, status: 'failed', cloudDeleted: true, error: 'EBUSY' })]))
  assert.deepEqual([...getFixups().keys()], [31])

  // 新批次把同一条搬成了：fixups 里必须已经没有它（否则红条永远消失不掉）
  writeBatch(batch([entry({ id: 31, status: 'moved' })]))
  assert.equal(getFixups().size, 0)

  // 切库不串号
  writeBatch(batch([entry({ id: 32, status: 'pending-move', cloudDeleted: true })]))
  assert.deepEqual([...getFixups().keys()], [32])
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-fixups-'))
  overridePathsForTest({ cacheDir: dirB })
  assert.equal(getFixups().size, 0)
})

test('同一 id 跨批次的最终状态才算数（补搬成功后 stuckCount 归零、movedCount 不重复计）', () => {
  // 现场：一批里搬迁失败（云端已删）→ 用户点补搬 → 新批次里 moved。
  // 台账是追加历史，旧批次那份 failed 不会被删改，所以汇总必须按 id 只认最新一条。
  useTempCache()
  writeBatch(batch([entry({ id: 51, status: 'failed', cloudDeleted: true, size: 100 })]))
  assert.equal(summarizeLedger().stuckCount, 1)
  assert.equal(summarizeLedger().movedCount, 0)

  // 新批次搬成（startedAt 更晚 → listBatches 排在前面）
  writeBatch(batch([entry({ id: 51, status: 'moved', cloudDeleted: true, size: 100 })]))
  const sum = summarizeLedger()
  assert.equal(sum.stuckCount, 0, '补搬成功后不该再提示「还没搬成」')
  assert.equal(sum.movedCount, 1, '同一条视频只能算一次已迁移')
  assert.equal(sum.movedBytes, 100)
  assert.deepEqual([...getFixups().keys()], [])
})

test('台账快照：多个读取入口共享一次解析，外部新增台账/写入后自动刷新', () => {
  const dir = useTempCache()
  writeBatch(batch([entry({ id: 61 }), entry({ id: 62, status: 'failed', cloudDeleted: true })]))

  const snap1 = getLedgerSnapshot()
  assert.equal(getLedgerSnapshot(), snap1, '账本未变化时复用同一份快照')
  assert.equal(listBatches(), snap1.batches)
  assert.equal(getMovedIds(), snap1.movedIds)
  assert.equal(getFixups(), snap1.fixups)
  assert.equal(snap1.summary.movedCount, 1)
  assert.equal(snap1.summary.stuckCount, 1)

  // 绕过 writeBatch 手工放一份新批次（模拟迁移进程/用户手动拷贝）：目录指纹变化后必须重建
  const external = batch([entry({ id: 63 })])
  fs.mkdirSync(path.join(dir, 'migrate-batches'), { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'migrate-batches', `${external.batchId}.json`),
    JSON.stringify(external),
    'utf8',
  )
  const snap2 = getLedgerSnapshot()
  assert.notEqual(snap2, snap1)
  assert.equal(snap2.batches.length, 2)
  assert.deepEqual(
    [...getMovedIds()].sort((a, b) => a - b),
    [61, 63],
  )

  // writeBatch 清空快照：下一轮立刻看到新条目
  writeBatch(batch([entry({ id: 64 })]))
  const snap3 = getLedgerSnapshot()
  assert.notEqual(snap3, snap2)
  assert.deepEqual(
    [...getMovedIds()].sort((a, b) => a - b),
    [61, 63, 64],
  )
})

test('listFixups：按容量降序、截断到 limit、给出合计字节', () => {
  useTempCache()
  writeBatch(
    batch([
      entry({ id: 41, size: 10, status: 'failed', cloudDeleted: true, error: 'x' }),
      entry({ id: 42, size: 300, status: 'failed', cloudDeleted: true }),
      entry({ id: 43, size: 50, status: 'pending-move', cloudDeleted: true }),
      // 已搬成的不该出现在补搬列表里
      entry({ id: 44, size: 999, status: 'moved' }),
    ]),
  )
  const all = listFixups(20)
  assert.equal(all.total, 3)
  // 合计只算待补搬的三条（10 + 300 + 50）
  assert.equal(all.totalBytes, 360)
  assert.deepEqual(
    all.items.map((i) => i.id),
    [42, 43, 41],
  )
  const page = listFixups(2)
  assert.equal(page.total, 3)
  assert.equal(page.items.length, 2)
  assert.deepEqual(
    page.items.map((i) => i.id),
    [42, 43],
  )
  // 失败原因要透传（前端要能说清「为什么卡住」）
  assert.equal(listFixups(20).items.find((i) => i.id === 41)?.error, 'x')
})
