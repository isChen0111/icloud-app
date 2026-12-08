/**
 * 视频迁移：台账单测
 *
 * 台账是「云端已删」的唯一证据，必须保证：
 *   ① 断电/重开进程后还能读出「哪些已搬、哪些云端已删但没搬」；
 *   ② 「已处理」只影响提醒，不改任何资产口径；
 *   ③ 坏文件（半截 JSON）不会让整个功能不可用。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { config } from '../config.js'
import type { MigrateBatch, MigrateLedgerEntry } from './types.js'
import {
  collectMoveFixups,
  collectMovedIds,
  getMovedIds,
  listBatches,
  newBatchId,
  readBatch,
  summarizeLedger,
  writeBatch,
} from './store.js'

/** 每个用例一个干净缓存目录（store 的路径全部从 config.cacheDir 派生） */
function useTempCache(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-store-'))
  config.cacheDir = dir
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
  config.cacheDir = path.join(dir, 'not-created-yet')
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
  assert.deepEqual([...getMovedIds()].sort((a, b) => a - b), [21, 22])

  // 换库（cacheDir 变）→ 缓存不能串到新库
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-other-'))
  config.cacheDir = dirB
  assert.deepEqual([...getMovedIds()], [])

  // 切回 A：重新读盘，仍是 A 的台账
  config.cacheDir = dirA
  assert.deepEqual([...getMovedIds()].sort((a, b) => a - b), [21, 22])
})
