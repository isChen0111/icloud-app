/**
 * 云端对齐检查：可信度判定单测
 *
 * 这些分支决定「能不能删本地文件」，每一条都要有对应用例：
 * 超时、退出码非 0、索引未就绪、清单为空、输出格式变化、数量骤降。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { evaluateIntegrity } from './integrity.js'
import type { InventoryResult } from './inventory.js'

function inventory(over: Partial<InventoryResult> = {}): InventoryResult {
  const files = over.files ?? [{ relPath: '2026/08/14/A.HEIC', absPath: 'F:\\probe\\2026\\08\\14\\A.HEIC' }]
  return {
    exitCode: 0,
    stdoutLines: files.length,
    unparsed: [],
    stderr: [],
    listingWarnings: [],
    timedOut: false,
    ...over,
    files,
  }
}

test('正常清单 → 可信', () => {
  // 本地只有 1 个文件时不做 10% 数量判断（小库合理），其余条件都不触发
  const result = evaluateIntegrity({ inventory: inventory(), localFiles: 1 })
  assert.deepEqual(result, { ok: true, reasons: [] })
})

test('超时 → 不可信', () => {
  const result = evaluateIntegrity({ inventory: inventory({ timedOut: true }), localFiles: 500 })
  assert.equal(result.ok, false)
  assert.match(result.reasons[0], /超时/)
})

test('退出码非 0 → 不可信，并带 stderr 尾部', () => {
  const result = evaluateIntegrity({
    inventory: inventory({ exitCode: 2, stderr: ['INFO ...', 'Error: Session expired'] }),
    localFiles: 500,
  })
  assert.equal(result.ok, false)
  assert.match(result.reasons[0], /code=2/)
  assert.match(result.reasons[0], /Session expired/)
})

test('输出含 has not finished indexing → 不可信', () => {
  const result = evaluateIntegrity({
    inventory: inventory({ stderr: ['Error: iCloud has not finished indexing'] }),
    localFiles: 500,
  })
  assert.equal(result.ok, false)
  assert.ok(result.reasons.some((r) => /索引/.test(r)))
})

test('输出含列表数量不一致告警 → 不可信（1.37.0+ 可能退出码为 0，不能只靠 exitCode）', () => {
  const result = evaluateIntegrity({
    inventory: inventory({
      listingWarnings: ["iCloud counts 3 items in the library but listed 1; the counts still don't match"],
    }),
    localFiles: 500,
  })
  assert.equal(result.ok, false)
  assert.ok(result.reasons.some((r) => /云端数量与列表条数不一致/.test(r)))
})

test('云端清单为空 → 不可信（认证/网络问题不等于云端真的没照片）', () => {
  const result = evaluateIntegrity({ inventory: inventory({ files: [], stdoutLines: 0 }), localFiles: 12 })
  assert.equal(result.ok, false)
  assert.match(result.reasons[0], /清单为空/)
})

test('无法识别的行超过阈值 → 不可信（输出格式变化）', () => {
  const files = Array.from({ length: 100 }, (_, i) => ({
    relPath: `2026/08/14/A${i}.HEIC`,
    absPath: `F:\\p\\A${i}`,
  }))
  const unparsed = Array.from({ length: 30 }, (_, i) => `garbage line ${i}`)
  const result = evaluateIntegrity({
    inventory: inventory({ files, stdoutLines: 130, unparsed }),
    localFiles: 100,
  })
  assert.equal(result.ok, false)
  assert.ok(result.reasons.some((r) => /无法识别/.test(r)))
})

test('云端数量不足本地 10%（本地 > 100）→ 不可信，交人工确认', () => {
  const files = Array.from({ length: 5 }, (_, i) => ({
    relPath: `2026/08/14/A${i}.HEIC`,
    absPath: `F:\\p\\A${i}`,
  }))
  const result = evaluateIntegrity({ inventory: inventory({ files, stdoutLines: 5 }), localFiles: 500 })
  assert.equal(result.ok, false)
  assert.ok(result.reasons.some((r) => /10%/.test(r)))
})

test('本地很少时不做 10% 判断（小库全删光也合理）', () => {
  const files = [{ relPath: '2026/08/14/A.HEIC', absPath: 'F:\\p\\A.HEIC' }]
  const result = evaluateIntegrity({ inventory: inventory({ files, stdoutLines: 1 }), localFiles: 2 })
  assert.equal(result.ok, true)
})
