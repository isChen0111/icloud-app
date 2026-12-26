/**
 * 统一弹性调度器单元测试（2026-12-21）
 *
 * 钉住以下不变量：
 *   ① 总运行数永不超过 totalCapacity；
 *   ② 后台（扫描 + 后台缩略图）运行数永不超过当前 sharedCapacity；
 *   ③ 默认 interactiveReserved=0：后台能用满总预算，交互任务到来后优先拿下一个空位；
 *      配置了交互保留额度时（未来动态保留能力）后台不能占用保留部分；
 *   ④ 扫描优先于后台缩略图，后台缩略图在扫描空闲时能吃满共享池；
 *   ⑤ 共享池缩容不抢占运行中任务，只影响后续派发；
 *   ⑥ waitForThumbnailsIdle 不等待扫描任务；
 *   ⑦ 任务异常不会泄漏额度；
 *   ⑧ 各类排队等待时长有累计/最大/最近值，供后续评估是否需要动态保留。
 */
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { ResourceScheduler } from './resourceScheduler.js'

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error(`waitFor 超时（${timeoutMs}ms）`)
    await delay(5)
  }
}

function makeGate(): { gate: Promise<void>; release: () => void } {
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  return { gate, release }
}

describe('ResourceScheduler 弹性共享池', () => {
  test('默认不固定交互保留：后台能用满总预算；交互到来后优先拿下一个空位', async () => {
    const scheduler = new ResourceScheduler({
      totalCapacity: 4,
      interactiveReserved: 0,
      sharedMin: 1,
      sharedInitial: 2,
      sharedMax: 4,
      scanMaxConcurrent: 2,
    })
    assert.equal(scheduler.interactiveReserved, 0)
    assert.equal(scheduler.sharedMax, 4)

    const bgGates = Array.from({ length: 5 }, () => makeGate())
    let bgStarted = 0
    const bgJobs = bgGates.map(({ gate }) =>
      scheduler.submit(async () => {
        bgStarted++
        await gate
      }, 'thumbnail-background'),
    )
    await waitFor(() => bgStarted === 2)

    scheduler.setSharedCapacity(4)
    await waitFor(() => bgStarted === 4)
    assert.equal(scheduler.snapshot().running.total, 4)
    assert.equal(scheduler.snapshot().running.thumbnailBackground, 4, '没有交互时后台可吃满总预算 4')

    let intStarted = false
    const intGate = makeGate()
    const intJob = scheduler.submit(async () => {
      intStarted = true
      await intGate.gate
    }, 'interactive')
    await delay(20)
    assert.equal(intStarted, false, '4 个后台占满总预算时交互也要等下一个空位')
    assert.equal(scheduler.snapshot().waiting.interactive, 1)

    bgGates[0]!.release()
    await waitFor(() => intStarted)
    const snap = scheduler.snapshot()
    assert.equal(snap.running.total, 4)
    assert.equal(snap.running.interactive, 1)
    assert.equal(snap.running.thumbnailBackground, 3, '空位优先给交互，后台从 4 降到 3')
    assert.equal(snap.waiting.thumbnailBackground, 1)

    bgGates[1]!.release()
    await waitFor(() => bgStarted === 5)
    assert.equal(scheduler.snapshot().running.thumbnailBackground, 3)
    assert.equal(scheduler.snapshot().running.interactive, 1, '交互仍占 1 个总预算，后台补回 3 个')
    assert.equal(scheduler.snapshot().running.total, 4)

    intGate.release()
    for (let i = 2; i < bgGates.length; i++) bgGates[i]!.release()
    await Promise.all([...bgJobs, intJob])
    assert.equal(scheduler.runningTotal, 0)

    const wait = scheduler.snapshot().waitMs.interactive
    assert.equal(wait.count, 1)
    assert.ok(wait.maxMs >= 5, `交互排队等待应被记录，实际 maxMs=${wait.maxMs}`)
  })

  test('交互保留能力保留（预留给未来动态保留）：后台不能占保留额度，交互可立即执行', async () => {
    const scheduler = new ResourceScheduler({
      totalCapacity: 4,
      interactiveReserved: 1,
      sharedMin: 1,
      sharedInitial: 2,
      sharedMax: 3,
      scanMaxConcurrent: 2,
    })

    let bgStarted = 0
    const bgGates = Array.from({ length: 5 }, () => makeGate())
    const bgJobs = bgGates.map(({ gate }) =>
      scheduler.submit(async () => {
        bgStarted++
        await gate
      }, 'thumbnail-background'),
    )
    await waitFor(() => bgStarted === 2)
    assert.equal(scheduler.snapshot().running.thumbnailBackground, 2, '初始共享池 2')
    assert.equal(scheduler.snapshot().waiting.thumbnailBackground, 3)

    // 扩张共享池 → 立即多派发一个后台任务
    scheduler.setSharedCapacity(3)
    await waitFor(() => bgStarted === 3)
    assert.equal(scheduler.snapshot().running.total, 3)
    assert.equal(scheduler.snapshot().running.thumbnailBackground, 3)
    assert.equal(scheduler.snapshot().waiting.thumbnailBackground, 2)

    // 后台占满共享池 3/3 时，交互任务仍可用保留额度立即执行
    const intGates = [makeGate(), makeGate()]
    let intStarted = 0
    const intJobs = intGates.map(({ gate }) =>
      scheduler.submit(async () => {
        intStarted++
        await gate
      }, 'interactive'),
    )
    await waitFor(() => intStarted === 1)
    assert.equal(scheduler.snapshot().running.total, 4, '总运行数 = 3 后台 + 1 交互 = 4')
    assert.equal(scheduler.snapshot().running.interactive, 1)
    assert.equal(scheduler.snapshot().waiting.interactive, 1, '总预算已满，第二个交互等待')

    // 释放一个后台任务 → 下一个空位必须给等待中的交互，而不是排队的后台
    bgGates[0]!.release()
    await waitFor(() => intStarted === 2)
    const snap = scheduler.snapshot()
    assert.equal(snap.running.interactive, 2)
    assert.equal(snap.running.thumbnailBackground, 2, '后台从 3 降到 2，未挤占交互')
    assert.equal(snap.running.total, 4)
    assert.equal(snap.waiting.interactive, 0)
    assert.equal(snap.waiting.thumbnailBackground, 2, '排队后台仍保持等待')

    // 清理所有任务
    for (let i = 1; i < bgGates.length; i++) bgGates[i]!.release()
    intGates[0]!.release()
    intGates[1]!.release()
    await Promise.all([...bgJobs, ...intJobs])
    assert.equal(scheduler.runningTotal, 0)
  })

  test('扫描优先于后台缩略图；扫描结束后后台缩略图继续使用共享池', async () => {
    const scheduler = new ResourceScheduler({
      totalCapacity: 4,
      interactiveReserved: 1,
      sharedMin: 2,
      sharedInitial: 2,
      sharedMax: 2,
      scanMaxConcurrent: 2,
    })

    const bgGates = [makeGate(), makeGate()]
    const bgJobs = bgGates.map(({ gate }) => scheduler.submit(() => gate, 'thumbnail-background'))
    await waitFor(() => scheduler.snapshot().running.thumbnailBackground === 2)

    let scanStarted = false
    const scanGate = makeGate()
    const scanJob = scheduler.submit(async () => {
      scanStarted = true
      await scanGate.gate
    }, 'scan')

    let extraBgStarted = false
    const extraBgGate = makeGate()
    const extraBgJob = scheduler.submit(async () => {
      extraBgStarted = true
      await extraBgGate.gate
    }, 'thumbnail-background')

    await delay(20)
    assert.equal(scanStarted, false, '共享池满时扫描也要等空位')
    assert.equal(extraBgStarted, false)
    assert.equal(scheduler.snapshot().waiting.scan, 1)

    // 释放一个后台缩略图 → 扫描优先启动
    bgGates[0]!.release()
    await waitFor(() => scanStarted)
    assert.equal(scheduler.snapshot().running.scan, 1)
    assert.equal(scheduler.snapshot().running.thumbnailBackground, 1)
    assert.equal(extraBgStarted, false, '扫描等待时不应再派发新的后台缩略图')

    // 释放另一个后台缩略图 → 共享池剩 1 份，排队后台缩略图继续执行
    bgGates[1]!.release()
    await waitFor(() => extraBgStarted)
    assert.equal(scheduler.snapshot().running.scan, 1)
    assert.equal(scheduler.snapshot().running.thumbnailBackground, 1)

    scanGate.release()
    extraBgGate.release()
    await Promise.all([...bgJobs, scanJob, extraBgJob])
    assert.equal(scheduler.runningTotal, 0)
  })

  test('共享池缩容不抢占运行中任务；运行中后台超过新上限时暂停派发新后台；交互仍可运行', async () => {
    const scheduler = new ResourceScheduler({
      totalCapacity: 4,
      interactiveReserved: 1,
      sharedMin: 1,
      sharedInitial: 3,
      sharedMax: 3,
      scanMaxConcurrent: 0,
    })

    const gates = Array.from({ length: 4 }, () => makeGate())
    let started = 0
    const jobs = gates.map(({ gate }) =>
      scheduler.submit(async () => {
        started++
        await gate
      }, 'thumbnail-background'),
    )
    await waitFor(() => started === 3)
    assert.equal(scheduler.snapshot().running.thumbnailBackground, 3)

    // 缩容到 1：已运行 3 个不被打断
    scheduler.setSharedCapacity(1)
    assert.equal(scheduler.snapshot().sharedCapacity, 1)
    assert.equal(scheduler.snapshot().running.thumbnailBackground, 3, '不抢占运行中任务')
    assert.equal(started, 3)

    // 新后台任务必须等运行中后台降到 1 以下才派发
    await delay(20)
    assert.equal(started, 3, '缩容后不能再派发新后台任务')

    // 交互任务仍可按总预算运行（3 后台 + 1 交互 = 4）
    const intGate = makeGate()
    let intStarted = false
    const intJob = scheduler.submit(async () => {
      intStarted = true
      await intGate.gate
    }, 'interactive')
    await waitFor(() => intStarted)
    assert.equal(scheduler.snapshot().running.total, 4)

    // 依次释放后台：3 → 2（仍 >1）→ 1（=1，仍不能派发新后台）→ 0（派发第 4 个）
    gates[0]!.release()
    await waitFor(() => scheduler.snapshot().running.thumbnailBackground === 2)
    await delay(15)
    assert.equal(started, 3)
    gates[1]!.release()
    await waitFor(() => scheduler.snapshot().running.thumbnailBackground === 1)
    await delay(15)
    assert.equal(started, 3)
    gates[2]!.release()
    await waitFor(() => started === 4)
    assert.equal(scheduler.snapshot().running.thumbnailBackground, 1)
    assert.equal(scheduler.snapshot().running.interactive, 1)

    gates[3]!.release()
    intGate.release()
    await Promise.all([...jobs, intJob])
    assert.equal(scheduler.runningTotal, 0)
  })

  test('waitForThumbnailsIdle 不等待扫描；缩略图有排队/运行时正确等待', async () => {
    const scheduler = new ResourceScheduler({
      totalCapacity: 2,
      interactiveReserved: 1,
      sharedMin: 1,
      sharedInitial: 1,
      sharedMax: 1,
      scanMaxConcurrent: 1,
    })

    const scanGate = makeGate()
    const scanJob = scheduler.submit(() => scanGate.gate, 'scan')
    await waitFor(() => scheduler.snapshot().running.scan === 1)

    // 只有扫描在跑 → 缩略图空闲应立即返回
    const idleResult = await Promise.race([
      scheduler.waitForThumbnailsIdle().then(() => 'idle'),
      delay(100).then(() => 'timeout'),
    ])
    assert.equal(idleResult, 'idle', 'waitForThumbnailsIdle 不应被扫描拖住')

    // 后台缩略图因共享池被扫描占满而排队 → 缩略图不再是空闲
    const thumbGate = makeGate()
    const thumbJob = scheduler.submit(() => thumbGate.gate, 'thumbnail-background')
    let thumbIdle = false
    const thumbIdlePromise = scheduler.waitForThumbnailsIdle().then(() => {
      thumbIdle = true
    })
    await delay(20)
    assert.equal(thumbIdle, false)
    assert.equal(scheduler.snapshot().waiting.thumbnailBackground, 1)

    // 扫描结束 → 后台缩略图开始运行，仍未空闲
    scanGate.release()
    await scanJob
    await waitFor(() => scheduler.snapshot().running.thumbnailBackground === 1)
    await delay(10)
    assert.equal(thumbIdle, false)

    thumbGate.release()
    await thumbJob
    await thumbIdlePromise
    assert.equal(thumbIdle, true)
  })

  test('任务抛错会正常释放额度且错误传播给调用方', async () => {
    const scheduler = new ResourceScheduler({
      totalCapacity: 1,
      interactiveReserved: 0,
      sharedMin: 1,
      sharedInitial: 1,
      sharedMax: 1,
      scanMaxConcurrent: 0,
    })
    await assert.rejects(
      scheduler.submit(async () => {
        throw new Error('boom')
      }, 'thumbnail-background'),
      /boom/,
    )
    const result = await scheduler.submit(async () => 'ok', 'thumbnail-background')
    assert.equal(result, 'ok')
    assert.equal(scheduler.runningTotal, 0)
  })

  test('reconfigure：升额立即派发已排队任务，降额不抢占运行中任务并等自然消化', async () => {
    const scheduler = new ResourceScheduler({
      totalCapacity: 2,
      interactiveReserved: 0,
      sharedMin: 1,
      sharedInitial: 1,
      sharedMax: 1,
      scanMaxConcurrent: 1,
    })
    const gates = Array.from({ length: 3 }, () => makeGate())
    let started = 0
    const jobs = gates.map(({ gate }) =>
      scheduler.submit(async () => {
        started++
        await gate
      }, 'thumbnail-background'),
    )
    await waitFor(() => started === 1)
    await delay(10)
    assert.equal(started, 1, '初始共享池 1 只允许一个后台运行')

    // 切到性能档：总预算 3、共享池上限 3、初始 3 → 排队者立刻启动
    scheduler.reconfigure({
      totalCapacity: 3,
      interactiveReserved: 0,
      sharedInitial: 3,
      sharedMin: 1,
      sharedMax: 3,
      scanMaxConcurrent: 2,
      thumbnailBackgroundMax: 3,
    })
    await waitFor(() => started === 3)
    const snap = scheduler.snapshot()
    assert.equal(snap.totalCapacity, 3)
    assert.equal(snap.sharedCapacity, 3)
    assert.equal(snap.sharedMax, 3)
    assert.equal(snap.scanMaxConcurrent, 2)
    assert.equal(snap.running.total, 3)

    // 切回保守档：总预算 2、共享池上限 1 → 运行中的 3 个不被抢占
    scheduler.reconfigure({
      totalCapacity: 2,
      interactiveReserved: 0,
      sharedInitial: 1,
      sharedMin: 1,
      sharedMax: 1,
      scanMaxConcurrent: 1,
      thumbnailBackgroundMax: 1,
    })
    const shrunk = scheduler.snapshot()
    assert.equal(shrunk.totalCapacity, 2)
    assert.equal(shrunk.sharedCapacity, 1)
    assert.equal(shrunk.running.total, 3, '不抢占运行中任务')
    assert.equal(scheduler.runningTotal, 3)

    for (const g of gates) g.release()
    await Promise.all(jobs)
    assert.equal(scheduler.runningTotal, 0)
    const after = scheduler.snapshot()
    assert.equal(after.sharedCapacity, 1)
    assert.equal(after.sharedMax, 1)
  })

  test('异步上下文：排队任务保留提交时的上下文，不跟随派发者也不串库', async () => {
    const scope = new AsyncLocalStorage<string>()
    const scheduler = new ResourceScheduler({
      totalCapacity: 1,
      interactiveReserved: 0,
      sharedMin: 1,
      sharedInitial: 1,
      sharedMax: 1,
      scanMaxConcurrent: 1,
    })

    const blockerGate = makeGate()
    const blockerStarted = makeGate()
    const blocker = scope.run('库A', () =>
      scheduler.submit(async () => {
        blockerStarted.release()
        await blockerGate.gate
        return scope.getStore()
      }, 'scan'),
    )
    await blockerStarted.gate

    // 共享池已被库A任务占满，下面两个任务只能排队等派发
    const queuedB = scope.run('库B', () => scheduler.submit(() => scope.getStore(), 'scan'))
    const queuedNone = scheduler.submit(() => scope.getStore(), 'scan')

    // 从第三个上下文释放阻塞任务：任务 A 结束后的 dispatch 不应把自己的上下文传染给排队者
    scope.run('库C', () => blockerGate.release())

    assert.equal(await blocker, '库A')
    assert.equal(await queuedB, '库B', '排队任务应看到提交时的上下文，而不是派发时的库A/库C')
    assert.equal(await queuedNone, undefined, '提交时没有上下文的任务，派发时也不能继承别人的上下文')
    assert.equal(scheduler.runningTotal, 0)
  })
})
