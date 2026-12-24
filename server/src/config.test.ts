import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_SYNC_STALL_TIMEOUT_MS } from './config.js'

test('同步无进展看门狗默认阈值为 2 分钟', () => {
  assert.equal(DEFAULT_SYNC_STALL_TIMEOUT_MS, 120_000)
})
