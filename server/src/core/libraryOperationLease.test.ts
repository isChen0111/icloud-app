import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  acquireLibraryOperation,
  libraryOperationHolder,
  operationConflictMessage,
  resetLibraryOperationLeasesForTest,
  type LibraryOperationKind,
} from './libraryOperationLease.js'

const ALL_KINDS: LibraryOperationKind[] = ['sync', 'import', 'migrate', 'clouddiff']

const KIND_LABEL: Record<LibraryOperationKind, RegExp> = {
  sync: /同步/,
  import: /导入/,
  migrate: /迁移/,
  clouddiff: /对齐|对比/,
}

test('libraryOperationLease：同库单写者互斥，释放后可重新获取', (t) => {
  t.after(() => resetLibraryOperationLeasesForTest())
  const first = acquireLibraryOperation(1, 'sync')
  assert.equal(first.ok, true)

  const second = acquireLibraryOperation(1, 'import')
  assert.equal(second.ok, false)
  if (!second.ok) {
    assert.equal(second.heldBy, 'sync')
    assert.match(operationConflictMessage('import', second.heldBy), /同步任务执行中/)
  }

  const sameKind = acquireLibraryOperation(1, 'sync')
  assert.equal(sameKind.ok, false)
  if (!sameKind.ok) {
    assert.match(operationConflictMessage('sync', sameKind.heldBy), /已有同步任务在执行中/)
  }

  // 不同库互不影响
  const other = acquireLibraryOperation(2, 'import')
  assert.equal(other.ok, true)
  assert.equal(libraryOperationHolder(2), 'import')
  other.ok && other.lease.release()
  assert.equal(libraryOperationHolder(2), null)
  assert.equal(libraryOperationHolder(1), 'sync', '释放其他库不得影响本库持有者')

  first.ok && first.lease.release()
  assert.equal(libraryOperationHolder(1), null)
  const after = acquireLibraryOperation(1, 'import')
  assert.equal(after.ok, true)
  after.ok && after.lease.release()
})

test('libraryOperationLease：release 幂等，旧租约重复释放不会误删新持有者', (t) => {
  t.after(() => resetLibraryOperationLeasesForTest())
  const old = acquireLibraryOperation(3, 'sync')
  assert.equal(old.ok, true)
  if (!old.ok) return
  old.lease.release()
  old.lease.release()
  assert.equal(libraryOperationHolder(3), null)

  const fresh = acquireLibraryOperation(3, 'import')
  assert.equal(fresh.ok, true)
  // 旧租约再释放一次：不能把 fresh 的租约删掉
  old.lease.release()
  assert.equal(libraryOperationHolder(3), 'import')
  fresh.ok && fresh.lease.release()
  assert.equal(libraryOperationHolder(3), null)
})

test('libraryOperationLease：四类操作两两互斥，同类型也拒绝', (t) => {
  t.after(() => resetLibraryOperationLeasesForTest())
  let id = 10
  for (const heldBy of ALL_KINDS) {
    for (const requested of ALL_KINDS) {
      id++
      const first = acquireLibraryOperation(id, heldBy)
      assert.equal(first.ok, true, `应能取得 ${heldBy} 租约`)
      const second = acquireLibraryOperation(id, requested)
      assert.equal(second.ok, false, `${heldBy} 持有期间 ${requested} 必须被拒`)
      if (!second.ok) {
        assert.equal(second.heldBy, heldBy)
        const msg = operationConflictMessage(requested, heldBy)
        assert.ok(msg.length > 0)
        if (requested === heldBy) {
          assert.match(msg, /已有/)
        } else {
          assert.ok(KIND_LABEL[heldBy].test(msg), `冲突文案应指出持有者：${msg}`)
          assert.ok(KIND_LABEL[requested].test(msg), `冲突文案应说明请求动作：${msg}`)
        }
      }
      first.ok && first.lease.release()
    }
  }
})

test('operationConflictMessage：关键冲突方向有明确提示', () => {
  assert.match(operationConflictMessage('sync', 'import'), /照片导入进行中.*再同步/)
  assert.match(operationConflictMessage('sync', 'migrate'), /视频迁移执行中.*再同步/)
  assert.match(operationConflictMessage('sync', 'clouddiff'), /云端对齐检查执行中.*再同步/)
  assert.match(operationConflictMessage('sync', 'sync'), /已有同步任务在执行中/)
  assert.match(operationConflictMessage('import', 'sync'), /同步任务执行中.*再导入/)
  assert.match(operationConflictMessage('import', 'migrate'), /视频迁移执行中.*再导入/)
  assert.match(operationConflictMessage('import', 'clouddiff'), /云端对齐检查执行中.*再导入/)
  assert.match(operationConflictMessage('import', 'import'), /已有导入任务执行中/)
  assert.match(operationConflictMessage('migrate', 'sync'), /同步任务执行中.*再迁移/)
  assert.match(operationConflictMessage('migrate', 'import'), /照片导入进行中.*再迁移/)
  assert.match(operationConflictMessage('migrate', 'clouddiff'), /云端对齐检查执行中.*再迁移/)
  assert.match(operationConflictMessage('migrate', 'migrate'), /已有迁移任务在执行/)
  assert.match(operationConflictMessage('clouddiff', 'sync'), /同步任务执行中.*再对比/)
  assert.match(operationConflictMessage('clouddiff', 'import'), /照片导入进行中.*再对比/)
  assert.match(operationConflictMessage('clouddiff', 'migrate'), /视频迁移执行中.*再对比/)
  assert.match(operationConflictMessage('clouddiff', 'clouddiff'), /已有对比任务在执行/)
})
