/**
 * core/jobs.ts 的口径测试（阶段 3-1）
 *
 * 这个模块是纯适配层，容易「看着对、口径悄悄变了」。所以这里逐条钉住改造前的行为：
 *   - 五种任务各自的忙碌判定（含 import 收尾态、sync 等待重试态）
 *   - 同时为真时的优先级（导入 → 同步 → 对齐检查 → 迁移 → 扫描）
 *   - 导入/扫描优先用任务状态记录的 libraryId；缺失时才回退到「当前库」
 */
import { testInLibrary as test } from '../test-utils/libraryScope.js'
import assert from 'node:assert/strict'
import {
  activeJob,
  activeLibraryTaskOf,
  busyKinds,
  isAnyJobBusy,
  isJobBusy,
  jobStateToken,
  JOB_LABEL,
  JOB_PRIORITY,
} from './jobs.js'
import { importState, importStateOf, resetImportState } from '../import/state.js'
import { syncState, syncStateOf, resetSyncState } from '../icloudpd/state.js'
import { cloudDiffState, resetCloudDiffState } from '../clouddiff/state.js'
import { migrateState } from '../migrate/state.js'
import { scanProgress, scanProgressOf } from '../scanner/state.js'

/** 每个用例前后把五份状态清干净：这些都是模块级单例，测试之间会互相污染 */
function resetAll(): void {
  resetImportState()
  resetSyncState()
  resetCloudDiffState()
  migrateState.status = 'idle'
  migrateState.libraryId = 0
  migrateState.message = ''
  scanProgress.status = 'idle'
  scanProgress.libraryId = 0
  scanProgress.message = ''
}

const idle = (): void => {
  assert.equal(activeJob(), null, '空闲时应返回 null')
  assert.equal(isAnyJobBusy(), false)
}

test('jobs: 初始（复位后）为空闲', () => {
  resetAll()
  idle()
})

test('jobs: 五种任务逐个能被识别，且带各自的文案', () => {
  resetAll()
  importState.status = 'running'
  importState.message = '正在归置'
  assert.deepEqual(
    { kind: activeJob()?.kind, message: activeJob()?.message },
    { kind: 'import', message: '正在归置' },
  )

  resetAll()
  syncState.status = 'running'
  syncState.libraryId = 7
  syncState.message = '正在下载'
  const sync = activeJob({ nameOf: (id) => (id === 7 ? '我的相册' : null) })
  assert.deepEqual(sync, { kind: 'sync', libraryId: 7, libraryName: '我的相册', message: '正在下载' })

  resetAll()
  cloudDiffState.status = 'running'
  cloudDiffState.libraryId = 3
  cloudDiffState.message = '对比中'
  assert.equal(activeJob()?.kind, 'clouddiff')
  assert.equal(activeJob()?.libraryId, 3)

  resetAll()
  migrateState.status = 'running'
  migrateState.libraryId = 2
  migrateState.message = '迁移中'
  assert.equal(activeJob()?.kind, 'migrate')

  resetAll()
  scanProgress.status = 'scanning'
  scanProgress.message = '扫到一半'
  assert.equal(activeJob()?.kind, 'scan')
})

test('jobs: 优先级 导入 > 同步 > 对齐检查 > 迁移 > 扫描', () => {
  resetAll()
  // 五个同时为真：应报导入
  importState.status = 'running'
  syncState.status = 'running'
  cloudDiffState.status = 'running'
  migrateState.status = 'running'
  scanProgress.status = 'scanning'
  assert.equal(activeJob()?.kind, 'import')
  assert.match(JOB_PRIORITY.join(','), /^import,sync,clouddiff,migrate,scan$/)

  // 逐个摘掉，验证顺序
  importState.status = 'done'
  assert.equal(activeJob()?.kind, 'sync')
  syncState.status = 'done'
  assert.equal(activeJob()?.kind, 'clouddiff')
  cloudDiffState.status = 'done'
  assert.equal(activeJob()?.kind, 'migrate')
  migrateState.status = 'done'
  assert.equal(activeJob()?.kind, 'scan')
  scanProgress.status = 'done'
  idle()
})

test('jobs: 导入的收尾态仍算忙（cancelled 且未 finishedAt）', () => {
  resetAll()
  importState.status = 'cancelled'
  importState.finishedAt = null
  assert.equal(isJobBusy('import'), true, '已请求取消但流水线未收尾，仍占着库')
  importState.finishedAt = new Date().toISOString()
  assert.equal(isJobBusy('import'), false, '收尾完成后放手')
})

test('jobs: 同步等待重试也算忙', () => {
  resetAll()
  syncState.status = 'waiting_retry'
  assert.equal(isJobBusy('sync'), true, '进程还活着，正在等重试')
  syncState.status = 'cancelled'
  assert.equal(isJobBusy('sync'), false)
})

test('jobs: 导入与扫描优先按任务归属上报 libraryId，缺失时回退当前库', () => {
  resetAll()
  importState.status = 'running'
  importState.libraryId = 5
  const importJob = activeJob({ nameOf: (id) => (id === 5 ? '照片库五' : null), currentLibraryId: () => 9 })
  assert.equal(importJob?.libraryId, 5, '导入状态里的目标库优先于当前挂载库')
  assert.equal(importJob?.libraryName, '照片库五', '库名也要用回退后的 id 解析')

  resetAll()
  scanProgress.status = 'scanning'
  scanProgress.libraryId = 9
  assert.equal(activeJob({ currentLibraryId: () => 5 })?.libraryId, 9)

  resetAll()
  importState.status = 'running'
  assert.equal(activeJob({ currentLibraryId: () => 5 })?.libraryId, 5, '缺少任务归属时仍兼容回退')
  // 没有解析器时不应抛错，只是拿不到库名
  assert.equal(activeJob()?.libraryName, null)
})

test('jobs: busyKinds 五项齐全且与 isJobBusy 同源', () => {
  resetAll()
  scanProgress.status = 'scanning'
  const matrix = busyKinds()
  assert.deepEqual(Object.keys(matrix).sort(), [...JOB_PRIORITY].sort())
  for (const kind of JOB_PRIORITY) assert.equal(matrix[kind], isJobBusy(kind), `${kind} 两处口径不一致`)
  assert.equal(matrix.scan, true)
  assert.equal(matrix.sync, false)
})

test('jobs: JOB_LABEL 五种任务都有中文短名', () => {
  for (const kind of JOB_PRIORITY) {
    assert.ok(JOB_LABEL[kind] && JOB_LABEL[kind].length >= 2, `${kind} 缺文案`)
  }
})

test('jobs: jobStateToken 拼接扫描/导入状态，显式库 id 不读当前作用域', () => {
  resetAll()
  scanProgress.status = 'done'
  importState.status = 'running'
  assert.equal(jobStateToken(), 'done:running')
  resetAll()

  const scanA = scanProgressOf(903)
  const impA = importStateOf(903)
  const scanB = scanProgressOf(904)
  const impB = importStateOf(904)
  try {
    scanA.status = 'scanning'
    impA.status = 'running'
    scanB.status = 'idle'
    impB.status = 'idle'
    assert.equal(jobStateToken(903), 'scanning:running')
    assert.equal(jobStateToken(904), 'idle:idle')
  } finally {
    scanA.status = 'idle'
    impA.status = 'idle'
    scanB.status = 'idle'
    impB.status = 'idle'
  }
})

test('jobs: activeLibraryTaskOf 按库显式读摘要，非当前库也能看到且按优先级取一个', () => {
  resetAll()
  const syncA = syncStateOf(910)
  const syncB = syncStateOf(911)
  const impA = importStateOf(910)
  const scanC = scanProgressOf(912)
  try {
    syncA.status = 'running'
    syncB.status = 'waiting_retry'
    assert.deepEqual(activeLibraryTaskOf(910), { kind: 'sync', status: 'running' })
    assert.deepEqual(activeLibraryTaskOf(911), { kind: 'sync', status: 'waiting_retry' })

    // 同库同时导入 + 同步：只上报优先级更高的导入
    impA.status = 'running'
    assert.deepEqual(activeLibraryTaskOf(910), { kind: 'import', status: 'running' })

    scanC.status = 'scanning'
    assert.deepEqual(activeLibraryTaskOf(912), { kind: 'scan', status: 'running' })
    assert.equal(activeLibraryTaskOf(913), null, '空闲库不产生摘要')
  } finally {
    syncA.status = 'idle'
    syncB.status = 'idle'
    impA.status = 'idle'
    scanC.status = 'idle'
  }
})
