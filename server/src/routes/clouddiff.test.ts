/**
 * 云端对齐路由：启动前的互斥守卫
 *
 * 迁移与对齐共用同库 cookie 目录，且对齐第一步会跑对账扫描、迁移搬迁阶段可能同时在移动文件；
 * 迁移进行中必须拒绝启动对齐，不能只靠迁移一侧检查对齐。
 */
import assert from 'node:assert/strict'
import Fastify from 'fastify'
import { testInLibrary as test } from '../test-utils/libraryScope.js'
import { registerCloudDiffRoutes } from './clouddiff.js'
import { resetCloudDiffState } from '../clouddiff/state.js'
import { resetSyncState } from '../icloudpd/state.js'
import { resetImportState } from '../import/state.js'
import { migrateState, resetMigrateState } from '../migrate/state.js'
import { scanProgress } from '../scanner/state.js'

test('clouddiff route: 视频迁移进行中时拒绝启动对齐', async () => {
  resetCloudDiffState()
  resetSyncState()
  resetImportState()
  resetMigrateState()
  scanProgress.status = 'idle'
  scanProgress.libraryId = 0
  scanProgress.message = ''

  const app = Fastify({ logger: false })
  await registerCloudDiffRoutes(app)
  try {
    migrateState.status = 'running'
    migrateState.phase = 'moving'
    const res = await app.inject({ method: 'POST', url: '/api/clouddiff/scan' })
    assert.equal(res.statusCode, 409)
    assert.match((res.json() as { error: string }).error, /视频迁移执行中.*等待完成或停止/)
  } finally {
    await app.close()
    resetMigrateState()
    resetCloudDiffState()
    resetSyncState()
    resetImportState()
  }
})
