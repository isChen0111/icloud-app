import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRegistrationPump } from './registrationPump.js'

/** 可手动放行的 dispatch 闸门，用来模拟「上一批还在登记，新路径继续到」 */
function createGate() {
  let release: (() => void) | null = null
  const wait = new Promise<void>((resolve) => {
    release = resolve
  })
  return { wait, release: () => release?.() }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

test('registrationPump：空闲时按 coalesce 合批并去重，flush 立即投递剩余路径', async () => {
  const dispatched: string[][] = []
  const pump = createRegistrationPump(
    async (paths) => {
      dispatched.push(paths)
    },
    { coalesceMs: 1000 },
  )

  pump.push(['/a.jpg', '/a.jpg'])
  pump.push(['/b.jpg'])
  assert.deepEqual(dispatched, [], '还没到 coalesce 时间，不应立刻 dispatch')

  await pump.flush()
  assert.deepEqual(dispatched, [['/a.jpg', '/b.jpg']], 'flush 取消定时器并立刻投递去重后的批次')
})

test('registrationPump：单飞投递期间新路径并入下一批，不并发也不重复', async () => {
  const gate = createGate()
  const dispatched: string[][] = []
  let concurrent = 0
  let maxConcurrent = 0
  const pump = createRegistrationPump(
    async (paths) => {
      concurrent++
      maxConcurrent = Math.max(maxConcurrent, concurrent)
      dispatched.push(paths)
      if (dispatched.length === 1) await gate.wait
      concurrent--
    },
    { coalesceMs: 5 },
  )

  pump.push(['/1.jpg'])
  await sleep(20)
  assert.deepEqual(dispatched, [['/1.jpg']], '第一批已开始投递且尚未完成')

  pump.push(['/2.jpg'])
  pump.push(['/3.jpg', '/2.jpg'])
  await sleep(20)
  assert.deepEqual(dispatched, [['/1.jpg']], '在飞期间不并发启动第二批')
  assert.equal(maxConcurrent, 1)

  gate.release()
  await pump.flush()
  assert.deepEqual(dispatched, [['/1.jpg'], ['/2.jpg', '/3.jpg']])
  assert.equal(maxConcurrent, 1)
})

test('registrationPump：dispatch 抛错不阻塞后续批次，错误交给 onError', async () => {
  const errors: unknown[] = []
  const dispatched: string[][] = []
  const pump = createRegistrationPump(
    async (paths) => {
      dispatched.push(paths)
      if (paths[0] === '/bad.jpg') throw new Error('boom')
    },
    { coalesceMs: 0, onError: (err) => errors.push(err) },
  )

  pump.push(['/bad.jpg'])
  await sleep(5) // 让第一批先开始并抛错，后续路径不被卡死也不并进同一批
  pump.push(['/ok.jpg'])
  await pump.flush()
  assert.deepEqual(dispatched, [['/bad.jpg'], ['/ok.jpg']])
  assert.equal(errors.length, 1)
})

test('registrationPump：dispose 丢弃未投递路径且不再接收新路径', async () => {
  const dispatched: string[][] = []
  const pump = createRegistrationPump(
    async (paths) => {
      dispatched.push(paths)
    },
    { coalesceMs: 1000 },
  )
  pump.push(['/late.jpg'])
  pump.dispose()
  pump.push(['/ignored.jpg'])
  await pump.flush()
  assert.deepEqual(dispatched, [])
})
