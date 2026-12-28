import test from 'node:test'
import assert from 'node:assert/strict'
import { dateToDir } from './date.js'

test('dateToDir：ISO8601 → YYYY/MM/DD 目录段', () => {
  assert.equal(dateToDir('2026-10-25T16:47:15+08:00'), '2026/10/25')
  assert.equal(dateToDir('2024-01-03T00:00:00Z'), '2024/01/03')
})
