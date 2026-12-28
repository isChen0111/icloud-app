/**
 * 启动互斥守卫口径测试（第二批 2B）
 *
 * 这些文案此前分散在 routes/import.ts、routes/clouddiff.ts、routes/migrate.ts
 * 各自手写；收口到 core/jobs.ts 后必须逐字、逐优先级钉死，避免重构悄悄改变
 * 用户看到的 409 提示，或改变多任务同时占用时的先后顺序。
 */
import { testInLibrary as test } from '../test-utils/libraryScope.js'
import assert from 'node:assert/strict'
import { assertCanStart, assertIdle, authStartConflict } from './jobs.js'
import { importState, resetImportState } from '../import/state.js'
import { disposeSyncState, resetSyncState, syncState, syncStateOf } from '../icloudpd/state.js'
import {
  cloudDiffState,
  cloudDiffStateOf,
  disposeCloudDiffState,
  resetCloudDiffState,
} from '../clouddiff/state.js'
import { migrateState, resetMigrateState } from '../migrate/state.js'
import { resetScanState, scanProgress } from '../scanner/state.js'

/** 每个用例从全空闲开始，避免模块级按库单例互相污染 */
function resetAll(): void {
  resetImportState()
  resetSyncState()
  resetCloudDiffState()
  resetMigrateState()
  resetScanState()
}

test('启动守卫 import：同步 → 扫描 → 导入自己，文案逐字保持', () => {
  resetAll()
  assert.equal(assertCanStart('import'), null)

  syncState.status = 'waiting_retry'
  assert.equal(assertCanStart('import'), '同步任务执行中，请先等待完成或取消后再导入')
  resetSyncState()

  scanProgress.status = 'scanning'
  assert.equal(assertCanStart('import'), '照片库扫描进行中，请稍候再导入')
  resetScanState()

  importState.status = 'running'
  assert.equal(assertCanStart('import'), '已有导入任务执行中，请等待完成或取消')
  importState.status = 'cancelled'
  importState.finishedAt = null
  assert.equal(assertCanStart('import'), '已有导入任务执行中，请等待完成或取消')
  importState.finishedAt = new Date().toISOString()
  assert.equal(assertCanStart('import'), null)

  // 三个同时占用时仍按旧顺序：同步优先，其次扫描，最后才是导入自己
  syncState.status = 'running'
  scanProgress.status = 'scanning'
  importState.status = 'running'
  assert.equal(assertCanStart('import'), '同步任务执行中，请先等待完成或取消后再导入')
  resetSyncState()
  assert.equal(assertCanStart('import'), '照片库扫描进行中，请稍候再导入')
  resetScanState()
  assert.equal(assertCanStart('import'), '已有导入任务执行中，请等待完成或取消')
})

test('启动守卫 sync：导入 → 同步自己 → 对齐 → 登录，文案逐字保持', () => {
  resetAll()
  assert.equal(assertCanStart('sync'), null)
  assert.equal(assertCanStart('sync', { authBusy: true }), '正在登录 iCloud，请先完成或取消登录后再同步')

  importState.status = 'running'
  syncState.status = 'waiting_retry'
  cloudDiffState.status = 'running'
  assert.equal(assertCanStart('sync', { authBusy: true }), '照片导入进行中，请等待完成或取消后再同步')
  resetImportState()
  assert.equal(assertCanStart('sync', { authBusy: true }), '已有同步任务在执行中，请等待或取消')
  resetSyncState()
  assert.equal(assertCanStart('sync', { authBusy: true }), '云端对齐检查执行中，请等待完成或取消后再同步')
  resetCloudDiffState()
  assert.equal(assertCanStart('sync', { authBusy: true }), '正在登录 iCloud，请先完成或取消登录后再同步')
  assert.equal(assertCanStart('sync'), null)
})

test('启动守卫 clouddiff：对齐自己 → 同步 → 登录 → 导入 → 迁移 → 扫描', () => {
  resetAll()
  assert.equal(assertCanStart('clouddiff'), null)
  assert.equal(assertCanStart('clouddiff', { authBusy: true }), '正在登录 iCloud，请先完成或取消登录')

  cloudDiffState.status = 'running'
  syncState.status = 'running'
  importState.status = 'running'
  migrateState.status = 'running'
  scanProgress.status = 'scanning'

  assert.equal(assertCanStart('clouddiff', { authBusy: true }), '已有对比任务在执行，请等待完成或取消')
  resetCloudDiffState()
  assert.equal(assertCanStart('clouddiff', { authBusy: true }), '同步任务执行中，请先等待完成或取消')
  resetSyncState()
  assert.equal(assertCanStart('clouddiff', { authBusy: true }), '正在登录 iCloud，请先完成或取消登录')
  assert.equal(assertCanStart('clouddiff'), '照片导入进行中，请等待完成或取消')
  resetImportState()
  assert.equal(assertCanStart('clouddiff'), '视频迁移执行中，请先等待完成或停止')
  resetMigrateState()
  assert.equal(assertCanStart('clouddiff'), '照片库扫描进行中，请稍候')
  resetScanState()
  assert.equal(assertCanStart('clouddiff'), null)
})

test('启动守卫 migrate-precheck：迁移自己 → 同步 → 登录 → 对齐 → 导入 → 扫描', () => {
  resetAll()
  assert.equal(assertCanStart('migrate-precheck'), null)

  migrateState.status = 'running'
  syncState.status = 'running'
  cloudDiffState.status = 'running'
  importState.status = 'running'
  scanProgress.status = 'scanning'

  assert.equal(assertCanStart('migrate-precheck', { authBusy: true }), '已有迁移任务在执行，请等待完成或停止')
  resetMigrateState()
  assert.equal(assertCanStart('migrate-precheck', { authBusy: true }), '同步任务执行中，请先等待完成或取消')
  resetSyncState()
  assert.equal(assertCanStart('migrate-precheck', { authBusy: true }), '正在登录 iCloud，请先完成或取消登录')
  assert.equal(assertCanStart('migrate-precheck'), '云端对齐检查执行中，请先等待完成或取消')
  resetCloudDiffState()
  assert.equal(assertCanStart('migrate-precheck'), '照片导入进行中，请等待完成或取消')
  resetImportState()
  assert.equal(assertCanStart('migrate-precheck'), '照片库扫描进行中，请稍候')
  resetScanState()
  assert.equal(assertCanStart('migrate-precheck'), null)
})

test('认证启动守卫：云端对齐先于同步，文案/错误码逐字保持，按显式库 id 隔离', () => {
  const cloudA = cloudDiffStateOf(921)
  const syncA = syncStateOf(921)
  const syncB = syncStateOf(922)
  try {
    assert.equal(authStartConflict(921), null)

    syncA.status = 'waiting_retry'
    assert.deepEqual(authStartConflict(921), {
      error: '同步任务执行中，请等待完成或取消后再登录',
      code: 'SYNC_BUSY',
    })
    syncA.status = 'running'
    assert.deepEqual(authStartConflict(921), {
      error: '同步任务执行中，请等待完成或取消后再登录',
      code: 'SYNC_BUSY',
    })

    cloudA.status = 'running'
    assert.deepEqual(authStartConflict(921), {
      error: '云端对齐检查执行中，请等待完成或取消后再登录',
      code: 'CLOUD_DIFF_BUSY',
    })
    assert.equal(authStartConflict(922), null, '其他库的状态不影响本库')
  } finally {
    disposeCloudDiffState(921)
    disposeCloudDiffState(922)
    disposeSyncState(921)
    disposeSyncState(922)
  }
})

test('assertIdle(delete-asset)：云端对齐/迁移运行时给出对应拒绝文案', () => {
  resetAll()
  cloudDiffState.status = 'running'
  cloudDiffState.libraryId = 7
  assert.equal(
    assertIdle('delete-asset', { nameOf: (id) => (id === 7 ? '我的相册' : null) }),
    '照片库「我的相册」云端对齐检查执行中，请先等待完成或取消后再删除照片',
  )
  resetCloudDiffState()

  migrateState.status = 'running'
  migrateState.libraryId = 7
  assert.equal(
    assertIdle('delete-asset', { nameOf: (id) => (id === 7 ? '我的相册' : null) }),
    '照片库「我的相册」视频迁移执行中，请先等待完成或停止后再删除照片',
  )
  resetAll()
})

test('assertIdle：可选登录态检查排在长任务之后，不改变原 delete-asset 文案', () => {
  resetAll()
  assert.equal(assertIdle('delete-asset', { authBusy: true }), '正在登录 iCloud，请先完成或取消登录')

  syncState.status = 'running'
  syncState.libraryId = 7
  assert.equal(
    assertIdle('delete-asset', {
      nameOf: (id) => (id === 7 ? '我的相册' : null),
      authBusy: true,
    }),
    '照片库「我的相册」同步任务执行中，请先等待完成或取消后再删除照片',
  )
})
