import test from 'node:test'
import assert from 'node:assert/strict'
import type { LibraryRow } from '../db/libraries.js'
import { buildSyncArgs } from './sync.js'

function fakeLib(over: Partial<LibraryRow> = {}): LibraryRow {
  return {
    id: 1,
    name: '测试库',
    library_root: 'Z:/PhotoLib/lib1',
    cache_dir: 'Z:/cache/lib1',
    cookie_dir: 'Z:/cache/lib1/cookies',
    account: 'test@example.com',
    auth_status: 'authed',
    created_at: '2026-01-01T00:00:00.000Z',
    last_sync_at: null,
    until_found: 20,
    recent_limit: 0,
    owner_user_id: 1,
    ...over,
  } as LibraryRow
}

test('sync 参数：下载不传 --set-exif-datetime（保持云端原片字节不变）', () => {
  for (const kind of ['full', 'inc'] as const) {
    const args = buildSyncArgs(fakeLib(), kind)
    assert.ok(!args.includes('--set-exif-datetime'), `${kind} 同步不得传 --set-exif-datetime`)
  }
})

test('sync 参数：增量保留 --until-found，recent_limit 仅在正数时追加', () => {
  const full = buildSyncArgs(fakeLib(), 'full')
  assert.ok(!full.includes('--until-found'))
  assert.ok(!full.includes('--recent'))

  const inc = buildSyncArgs(fakeLib({ until_found: 30, recent_limit: 100 }), 'inc')
  assert.deepEqual(inc.slice(-4), ['--until-found', '30', '--recent', '100'])
})
