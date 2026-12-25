import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  acquireLibraryTransfer,
  libraryTransferHolder,
  resetLibraryTransferLeasesForTest,
  transferConflictMessage,
} from './libraryTransferLease.js'

test('libraryTransferLease：同库单写者互斥，释放后可重新获取', (t) => {
  t.after(() => resetLibraryTransferLeasesForTest())
  const first = acquireLibraryTransfer(1, 'sync')
  assert.equal(first.ok, true)

  const second = acquireLibraryTransfer(1, 'import')
  assert.equal(second.ok, false)
  if (!second.ok) {
    assert.equal(second.heldBy, 'sync')
    assert.match(transferConflictMessage('import', second.heldBy), /同步任务执行中/)
  }

  const sameKind = acquireLibraryTransfer(1, 'sync')
  assert.equal(sameKind.ok, false)
  if (!sameKind.ok) {
    assert.match(transferConflictMessage('sync', sameKind.heldBy), /已有同步任务在执行中/)
  }

  // 不同库互不影响
  const other = acquireLibraryTransfer(2, 'import')
  assert.equal(other.ok, true)
  assert.equal(libraryTransferHolder(2), 'import')
  other.ok && other.lease.release()
  assert.equal(libraryTransferHolder(2), null)
  assert.equal(libraryTransferHolder(1), 'sync', '释放其他库不得影响本库持有者')

  first.ok && first.lease.release()
  assert.equal(libraryTransferHolder(1), null)
  const after = acquireLibraryTransfer(1, 'import')
  assert.equal(after.ok, true)
  after.ok && after.lease.release()
})

test('libraryTransferLease：release 幂等，旧租约重复释放不会误删新持有者', (t) => {
  t.after(() => resetLibraryTransferLeasesForTest())
  const old = acquireLibraryTransfer(3, 'sync')
  assert.equal(old.ok, true)
  if (!old.ok) return
  old.lease.release()
  old.lease.release()
  assert.equal(libraryTransferHolder(3), null)

  const fresh = acquireLibraryTransfer(3, 'import')
  assert.equal(fresh.ok, true)
  // 旧租约再释放一次：不能把 fresh 的租约删掉
  old.lease.release()
  assert.equal(libraryTransferHolder(3), 'import')
  fresh.ok && fresh.lease.release()
  assert.equal(libraryTransferHolder(3), null)
})

test('transferConflictMessage：同步/导入两个方向都有明确提示', () => {
  assert.match(transferConflictMessage('sync', 'import'), /照片导入进行中/)
  assert.match(transferConflictMessage('sync', 'sync'), /已有同步任务在执行中/)
  assert.match(transferConflictMessage('import', 'sync'), /同步任务执行中/)
  assert.match(transferConflictMessage('import', 'import'), /已有导入任务执行中/)
})
