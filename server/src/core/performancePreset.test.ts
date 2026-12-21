/**
 * 性能预设持久化与运行时应用单测：
 * - 存储键值在 meta.db 的 app_settings 表（v11 迁移建表）；
 * - 启动读取无效/缺失回落到 auto；
 * - 切换后全局资源画像与共享调度器同步更新，并写回数据库。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { initializeMetaDb } from '../db/metaMigrations.js'
import {
  initializePerformancePreset,
  readStoredPerformancePreset,
  setPerformancePreset,
  writeStoredPerformancePreset,
} from './performancePreset.js'
import {
  detectResourceProfile,
  getPerformancePreset,
  publicResourceSnapshot,
  resourceProfile,
} from './resources.js'
import { resourceScheduler } from './resourceScheduler.js'

test('app_settings：性能预设读写、覆盖，缺失/非法值回落 auto，切换后预算立即生效', () => {
  const db = new Database(':memory:')
  initializeMetaDb(db)
  try {
    assert.equal(readStoredPerformancePreset(db), null, '全新库没有预设记录')

    // 非法值：启动时回落 auto
    writeStoredPerformancePreset(db, 'turbo')
    assert.equal(initializePerformancePreset(db), 'auto')
    assert.equal(getPerformancePreset(), 'auto')
    assert.equal(publicResourceSnapshot().preset, 'auto')
    assert.equal(resourceProfile.thumb.total, detectResourceProfile({ preset: 'auto' }).thumb.total)

    // 写入 conservative → 启动读取并应用
    writeStoredPerformancePreset(db, 'conservative')
    assert.equal(readStoredPerformancePreset(db), 'conservative')
    assert.equal(initializePerformancePreset(db), 'conservative')
    assert.equal(getPerformancePreset(), 'conservative')
    assert.equal(publicResourceSnapshot().preset, 'conservative')
    const cons = detectResourceProfile({ preset: 'conservative' })
    assert.equal(resourceProfile.thumb.total, cons.thumb.total)
    assert.equal(resourceProfile.thumb.backgroundMax, cons.thumb.backgroundMax)
    assert.equal(resourceScheduler.totalCapacity, cons.thumb.total)
    assert.equal(resourceScheduler.sharedMax, cons.thumb.backgroundMax)
    assert.equal(resourceScheduler.snapshot().sharedCapacity, cons.thumb.backgroundInitial)

    // 运行时切换 performance → 写库 + 全局预算与调度器同步
    assert.equal(setPerformancePreset('performance', db), 'performance')
    assert.equal(readStoredPerformancePreset(db), 'performance')
    assert.equal(getPerformancePreset(), 'performance')
    const perf = detectResourceProfile({ preset: 'performance' })
    assert.equal(resourceProfile.thumb.total, perf.thumb.total)
    assert.equal(resourceScheduler.totalCapacity, perf.thumb.total)
    assert.equal(resourceScheduler.sharedMax, perf.thumb.backgroundMax)
  } finally {
    // 还原全局状态，避免影响同进程其他测试
    setPerformancePreset('auto', db)
    db.close()
  }
})
