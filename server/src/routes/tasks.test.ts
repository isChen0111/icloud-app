/**
 * 一键叫停测试（阶段 3-9）
 *
 * 做法：直接改写各 domain 的状态单例（与 routes/libraries.test.ts 同一套路），
 * 再走 `POST /api/tasks/cancel-all` 的 HTTP 注入 —— 既验判定（cancelAll 的返回），
 * 也验路由确实挂上了、且各 domain 的 cancel 真的被调用到（状态真的变了）。
 *
 * 不 mock 任何 cancel：这些函数本身都带「不在跑就空转」的守卫，
 * 只要断言「该变的变了、不该变的没变」，就等于验证了守卫还在。
 */
import { testInLibrary as test } from '../test-utils/libraryScope.js'
import assert from 'node:assert/strict'
import Fastify from 'fastify'
import { registerTaskRoutes } from './tasks.js'
import { importState } from '../import/state.js'
import { syncState, resetSyncState } from '../icloudpd/state.js'
import { cloudDiffState } from '../clouddiff/state.js'
import { migrateState } from '../migrate/state.js'
import { scanProgress } from '../scanner/state.js'

/** 把四种任务全部复位成空闲（每个用例开头都调，避免互相污染） */
function resetAllJobs(): void {
  resetSyncState()
  importState.status = 'idle'
  importState.phase = 'idle'
  importState.cancelRequested = false
  importState.finishedAt = null
  importState.message = ''
  cloudDiffState.status = 'idle'
  cloudDiffState.phase = 'idle'
  cloudDiffState.message = ''
  migrateState.status = 'idle'
  migrateState.cancelRequested = false
  migrateState.message = ''
  scanProgress.status = 'idle'
  scanProgress.message = ''
}

async function buildApp() {
  const app = Fastify({ logger: false })
  await registerTaskRoutes(app)
  await app.ready()
  return app
}

test('cancel-all：全空闲 → 200、什么都没停、文案说「没有正在执行的任务」', async () => {
  resetAllJobs()
  const app = await buildApp()
  try {
    const res = await app.inject({ method: 'POST', url: '/api/tasks/cancel-all' })
    assert.equal(res.statusCode, 200)
    const body = res.json() as { cancelled: string[]; notCancellable: string[]; message: string }
    assert.deepEqual(body.cancelled, [])
    assert.deepEqual(body.notCancellable, [])
    assert.equal(body.message, '当前没有正在执行的任务')
  } finally {
    await app.close()
  }
})

test('cancel-all：同步在跑 → 真被取消（状态落 cancelled），响应带 sync', async () => {
  resetAllJobs()
  syncState.status = 'running'
  syncState.message = '正在下载…'
  const app = await buildApp()
  try {
    const res = await app.inject({ method: 'POST', url: '/api/tasks/cancel-all' })
    const body = res.json() as { cancelled: string[]; message: string }
    assert.deepEqual(body.cancelled, ['sync'])
    assert.match(body.message, /已请求取消：同步/)
    // cancel 真被调用：状态已不再是 running
    assert.equal(syncState.status, 'cancelled')
    assert.equal(syncState.message, '任务已取消')
  } finally {
    await app.close()
    resetAllJobs()
  }
})

test('cancel-all：导入在拷文件阶段 → 受理，cancelRequested 置真', async () => {
  resetAllJobs()
  importState.status = 'running'
  importState.phase = 'copying'
  const app = await buildApp()
  try {
    const res = await app.inject({ method: 'POST', url: '/api/tasks/cancel-all' })
    const body = res.json() as { cancelled: string[]; notCancellable: string[] }
    assert.deepEqual(body.cancelled, ['import'])
    assert.deepEqual(body.notCancellable, [])
    assert.equal(importState.cancelRequested, true)
  } finally {
    await app.close()
    resetAllJobs()
  }
})

test('cancel-all：导入已进入入库阶段 → 不谎报「已取消」，归入 notCancellable 并说明原因', async () => {
  resetAllJobs()
  importState.status = 'running'
  importState.phase = 'scanning'
  const app = await buildApp()
  try {
    const res = await app.inject({ method: 'POST', url: '/api/tasks/cancel-all' })
    const body = res.json() as { cancelled: string[]; notCancellable: string[]; message: string }
    assert.deepEqual(body.cancelled, [])
    assert.deepEqual(body.notCancellable, ['import'])
    assert.match(body.message, /导入正在入库/)
    // 关键：没有把 cancelRequested 置真（否则收尾逻辑会把一次成功入库写成 cancelled）
    assert.equal(importState.cancelRequested, false)
    assert.equal(importState.status, 'running')
  } finally {
    await app.close()
    resetAllJobs()
  }
})

test('cancel-all：扫描在跑 → 如实说停不下来（scanner 没有取消机制）', async () => {
  resetAllJobs()
  scanProgress.status = 'scanning'
  scanProgress.message = '正在遍历目录…'
  const app = await buildApp()
  try {
    const res = await app.inject({ method: 'POST', url: '/api/tasks/cancel-all' })
    const body = res.json() as { cancelled: string[]; notCancellable: string[]; message: string }
    assert.deepEqual(body.cancelled, [])
    assert.deepEqual(body.notCancellable, ['scan'])
    assert.match(body.message, /扫描不支持中途停止/)
    // 扫描状态不被 cancel 改动（等它自己跑完）
    assert.equal(scanProgress.status, 'scanning')
  } finally {
    await app.close()
    resetAllJobs()
  }
})

test('cancel-all：多任务同时 → cancelled 按优先级排序（导入 > 同步 > 对齐 > 迁移）', async () => {
  resetAllJobs()
  importState.status = 'running'
  importState.phase = 'copying'
  syncState.status = 'waiting_retry'
  cloudDiffState.status = 'running'
  migrateState.status = 'running'
  const app = await buildApp()
  try {
    const res = await app.inject({ method: 'POST', url: '/api/tasks/cancel-all' })
    const body = res.json() as { cancelled: string[]; message: string }
    assert.deepEqual(body.cancelled, ['import', 'sync', 'clouddiff', 'migrate'])
    assert.equal(migrateState.cancelRequested, true)
    assert.equal(cloudDiffState.status, 'cancelled')
  } finally {
    await app.close()
    resetAllJobs()
  }
})

test('cancel-all：响应不缓存（结果只对「刚才那一瞬」有效）', async () => {
  resetAllJobs()
  const app = await buildApp()
  try {
    const res = await app.inject({ method: 'POST', url: '/api/tasks/cancel-all' })
    assert.equal(res.headers['cache-control'], 'no-store')
  } finally {
    await app.close()
  }
})
