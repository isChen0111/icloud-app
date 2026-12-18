/**
 * 硬件资源画像与自适应预算单测（2026-12-17 多库/自适应改造）
 *
 * 钉住三组不变量：
 *   ① 分档与公式是纯函数：不同 CPU/内存档位得到合理的总槽位、交互保留、后台初始与线程数；
 *   ② 环境变量覆盖只覆盖指定项，其余公式不受影响；
 *   ③ 后台自适应只降后台（AIMD），交互保留槽位与总槽位不随之变化；
 *   ④ Semaphore 等待者 FIFO，只排队不拒绝。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  AdaptiveBackgroundController,
  Semaphore,
  detectResourceProfile,
  nextBackgroundConcurrency,
} from './resources.js'

test('资源画像：低配（≤4核或≤8GB）→ 总槽位 2~4，交互保留至少 1，long-task=1', () => {
  const p = detectResourceProfile({ cpuCores: 4, totalMemoryMb: 8192, env: {} })
  assert.equal(p.tier, 'low')
  assert.ok(p.thumb.total >= 2 && p.thumb.total <= 4, `total=${p.thumb.total}`)
  assert.equal(p.thumb.interactive, 1)
  assert.equal(p.thumb.backgroundInitial, p.thumb.total - p.thumb.interactive)
  assert.equal(p.tasks.maxConcurrent, 1)
  assert.equal(p.scan.maxConcurrent, 1)
  assert.equal(p.client.thumbConcurrency, p.thumb.total, '前端并发 = 总槽位（不超过 4）')
})

test('资源画像：中配（8核/16GB）→ medium，缩略图总槽位 2~6，preJob 线程 1~2', () => {
  const p = detectResourceProfile({ cpuCores: 8, totalMemoryMb: 16384, env: {} })
  assert.equal(p.tier, 'medium')
  assert.equal(p.usableCores, 6, '大于 4 核时为系统/UI 预留 2 核')
  assert.ok(p.thumb.total >= 2 && p.thumb.total <= 6)
  assert.ok(p.thumb.interactive >= 1 && p.thumb.interactive <= 2)
  assert.ok(p.thumb.perJobThreads >= 1 && p.thumb.perJobThreads <= 2)
  assert.equal(p.tasks.maxConcurrent, 2)
  assert.equal(p.heavy.concurrency, 2, '≥8核且≥16GB 允许 2 个重型解码')
  // 前端预算 = 总槽位（上限 4），不再等同于后端交互保留槽位
  assert.equal(p.client.thumbConcurrency, p.thumb.total)
  assert.ok(p.client.thumbConcurrency <= 4)
})

test('资源画像：高配（≥12核且≥32GB）→ high，缩略图上限 8，前端预算不超过 4', () => {
  const p = detectResourceProfile({ cpuCores: 16, totalMemoryMb: 32768, env: {} })
  assert.equal(p.tier, 'high')
  assert.equal(p.thumb.total, 8)
  assert.equal(p.thumb.interactive, 2)
  assert.equal(p.thumb.backgroundInitial, 6)
  assert.equal(p.client.thumbConcurrency, 4, '高配总槽位 8，但前端上限 4（给其他请求留连接）')
  assert.ok(p.uvThreadpoolSize >= 4 && p.uvThreadpoolSize <= 16)
})

test('环境变量覆盖：THUMB_CONCURRENCY / TASK_CONCURRENCY / RESOURCE_PROFILE 会被记录但互不影响', () => {
  const p = detectResourceProfile({
    cpuCores: 8,
    totalMemoryMb: 16384,
    env: { RESOURCE_PROFILE: 'high', THUMB_CONCURRENCY: '5', TASK_CONCURRENCY: '4' },
  })
  assert.equal(p.tier, 'high')
  assert.equal(p.thumb.total, 5)
  assert.equal(p.thumb.interactive, 2, '交互保留按覆盖后的总槽位推导')
  assert.equal(p.client.thumbConcurrency, 4, '总槽位 5 仍被前端上限 4 钳制')
  assert.equal(p.thumb.backgroundInitial, 3)
  assert.equal(p.tasks.maxConcurrent, 4)
  assert.deepEqual(p.overrides.sort(), ['RESOURCE_PROFILE=high', 'TASK_CONCURRENCY=4', 'THUMB_CONCURRENCY=5'])
})

test('边界：THUMB_CONCURRENCY=1 时如实不保留交互槽位，后台仍可用唯一槽位', () => {
  const p = detectResourceProfile({
    cpuCores: 8,
    totalMemoryMb: 16384,
    env: { THUMB_CONCURRENCY: '1' },
  })
  assert.equal(p.thumb.total, 1)
  assert.equal(p.thumb.interactive, 0, '单槽位不可能既留 1 个交互槽又让后台运行')
  assert.equal(p.thumb.backgroundInitial, 1)
  assert.equal(p.thumb.backgroundMin, 1)
  assert.equal(p.thumb.backgroundMax, 1)
  assert.equal(p.client.thumbConcurrency, 1, '前端仍至少有 1 个缩略图请求并发')
})

test('后台自适应纯函数：事件循环延迟 >80ms 或内存 <8% 降载；健康时最多加回 1', () => {
  const bounds = { min: 1, max: 6 }
  assert.equal(
    nextBackgroundConcurrency(4, bounds, { eventLoopP99Ms: 120, freeMemoryRatio: 0.5 }),
    3,
    '事件循环延迟过高 → 后台 -1',
  )
  assert.equal(
    nextBackgroundConcurrency(4, bounds, { eventLoopP99Ms: 10, freeMemoryRatio: 0.05 }),
    3,
    '可用内存过低 → 后台 -1',
  )
  assert.equal(
    nextBackgroundConcurrency(1, bounds, { eventLoopP99Ms: 200, freeMemoryRatio: 0.01 }),
    1,
    '不能降到下限以下',
  )
  assert.equal(
    nextBackgroundConcurrency(4, bounds, { eventLoopP99Ms: 10, freeMemoryRatio: 0.5 }),
    5,
    '健康 → 加回 1',
  )
})

test('AdaptiveBackgroundController：降载立即生效，恢复需要连续健康且过冷却期（防抖）', () => {
  const values: number[] = []
  const ctl = new AdaptiveBackgroundController({
    initial: 4,
    min: 1,
    max: 6,
    onAdjust: (v) => values.push(v),
  })
  // 一次高延迟 → 立刻降 1
  assert.equal(ctl.observe({ eventLoopP99Ms: 120, freeMemoryRatio: 0.5 }, 1000), 3)
  // 单次健康不够：需要连续 3 次且距上次调整 ≥6s
  assert.equal(ctl.observe({ eventLoopP99Ms: 10, freeMemoryRatio: 0.5 }, 2000), 3)
  assert.equal(ctl.observe({ eventLoopP99Ms: 10, freeMemoryRatio: 0.5 }, 3000), 3)
  assert.equal(ctl.observe({ eventLoopP99Ms: 10, freeMemoryRatio: 0.5 }, 4000), 3)
  // 冷却期过了（≥6000ms）且连续健康达到 3 次 → 加回 1
  assert.equal(ctl.observe({ eventLoopP99Ms: 10, freeMemoryRatio: 0.5 }, 8000), 4)
  assert.deepEqual(values, [3, 4])
})

test('Semaphore：等待者按 FIFO 获得槽位，release 幂等', async () => {
  const sem = new Semaphore(1)
  const release1 = await sem.acquire()
  const order: number[] = []
  const p2 = sem.acquire().then((r) => {
    order.push(2)
    return r
  })
  const p3 = sem.acquire().then((r) => {
    order.push(3)
    return r
  })
  assert.equal(sem.running, 1)
  assert.equal(sem.waiting, 2)

  release1()
  release1() // 二次 release 不应多释放
  const r2 = await p2
  assert.deepEqual(order, [2])
  r2()
  const r3 = await p3
  assert.deepEqual(order, [2, 3])
  r3()
  assert.equal(sem.running, 0)
  assert.equal(sem.waiting, 0)
})
