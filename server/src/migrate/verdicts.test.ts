/**
 * 视频迁移：预检结论缓存单测
 *
 * 这套缓存决定「哪些 id 可以不再跑云端就能执行」，所以两条边界必须钉死：
 *   ① 过期结论不能再用（否则会拿半小时前的云端快照去删）；
 *   ② 换库必须整体作废（assetId 是库内自增，串库就是把 B 库的文件按 A 库的结论删掉）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { runWithLibrary } from '../core/libraryRuntime.js'
import { disposeMigrateLibrary } from './index.js'
import { migrateStateOf } from './state.js'
import { VerdictStore, VERDICT_TTL_MS, verdictStore } from './verdicts.js'

test('写入后能取到；过期视为没有', () => {
  const s = new VerdictStore()
  s.bindLibrary(1)
  s.set(5, { kind: 'ok', at: 1000, runId: 'r1' })
  assert.equal(s.getFresh(5, 1000)?.kind, 'ok')
  assert.equal(s.getFresh(5, 1000 + VERDICT_TTL_MS)?.kind, 'ok', '正好到期仍算新鲜')
  assert.equal(s.getFresh(5, 1000 + VERDICT_TTL_MS + 1), null, '过期一秒就作废')
  assert.equal(s.getFresh(6, 1000), null, '没写过就是没有')
})

test('missingIds 只挑没有新鲜结论的（增量预检的依据）', () => {
  const s = new VerdictStore()
  s.bindLibrary(1)
  s.set(1, { kind: 'ok', at: 1000, runId: 'r1' })
  s.set(2, { kind: 'cloud-missing', at: 1000, runId: 'r1' })
  const now = 2000
  assert.deepEqual(s.missingIds([1, 2, 3], now), [3], '非 ok 的结论也算「有结论」，不必重跑')
  assert.deepEqual(s.freshIds([1, 2, 3], now), [1, 2])
})

test('非 ok 结论也会被缓存：重复预检不必再问云端', () => {
  const s = new VerdictStore()
  s.bindLibrary(1)
  s.set(7, { kind: 'target-exists-same', detail: '同名同大小', at: 1000, runId: 'r1' })
  assert.deepEqual(s.missingIds([7], 1500), [])
  assert.equal(s.getFresh(7, 1500)?.detail, '同名同大小')
})

test('换库整体作废；同库重复 bind 不清空', () => {
  const s = new VerdictStore()
  s.bindLibrary(1)
  s.set(1, { kind: 'ok', at: 1000, runId: 'r1' })
  s.bindLibrary(1)
  assert.equal(s.getFresh(1, 1000)?.kind, 'ok', '同一个库不该被清')
  s.bindLibrary(2)
  assert.equal(s.getFresh(1, 1000), null, '换库必须清空')
  assert.equal(s.currentLibraryId, 2)
})

test('快照与统计都丢掉过期项', () => {
  const s = new VerdictStore()
  s.bindLibrary(1)
  s.set(1, { kind: 'ok', at: 1000, runId: 'r1' })
  s.set(2, { kind: 'cloud-missing', at: 1000, runId: 'r1' })
  s.set(3, { kind: 'ok', at: 10_000_000, runId: 'r2' })

  const fresh = s.snapshot(10_000_000)
  assert.equal(fresh.length, 1)
  assert.equal(fresh[0].id, 3)

  const counts = s.counts(10_000_000)
  assert.deepEqual(counts, { ok: 1, bad: 0, total: 1 })
})

test('clear 之后一条不剩（删库/切库路径）', () => {
  const s = new VerdictStore()
  s.bindLibrary(1)
  s.set(1, { kind: 'ok', at: 1000, runId: 'r1' })
  s.clear()
  assert.deepEqual(s.snapshot(1000), [])
  assert.equal(s.lastUpdatedAt, null)
})

test('disposeMigrateLibrary 同时释放迁移状态与预检结论缓存', () => {
  const lib = {
    libraryId: 915,
    root: '/tmp/migrate-dispose-test/PhotoLib',
    cacheDir: '/tmp/migrate-dispose-test/cache',
    dbPath: '/tmp/migrate-dispose-test/cache/library.db',
    cookieDir: '/tmp/migrate-dispose-test/cookies',
  }
  try {
    migrateStateOf(915).status = 'running'
    runWithLibrary(lib, () => {
      verdictStore.bindLibrary(915)
      verdictStore.set(1, { kind: 'ok', at: Date.now(), runId: 'r1' })
      assert.equal(verdictStore.snapshot().length, 1)
    })

    disposeMigrateLibrary(915)

    assert.equal(migrateStateOf(915).status, 'idle')
    runWithLibrary(lib, () => assert.deepEqual(verdictStore.snapshot(), []))
  } finally {
    disposeMigrateLibrary(915)
  }
})
