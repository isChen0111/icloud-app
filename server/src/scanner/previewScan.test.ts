import assert from 'node:assert/strict'
import test from 'node:test'
import { createAdaptivePreviewScan } from './previewScan.js'

const flush = async (): Promise<void> => {
  await Promise.resolve()
  await Promise.resolve()
}

function makeHarness(overrides: Partial<Parameters<typeof createAdaptivePreviewScan>[0]> = {}) {
  let time = 10_000
  let busy = false
  const calls: string[] = []
  const trigger = createAdaptivePreviewScan({
    source: 'import',
    everyFiles: 100,
    minIntervalMs: 20_000,
    isScanBusy: () => busy,
    dispatch: () => {
      calls.push(`scan@${time}`)
    },
    now: () => time,
    ...overrides,
  })
  return {
    trigger,
    calls,
    advance(ms: number) {
      time += ms
    },
    setBusy(v: boolean) {
      busy = v
    },
  }
}

test('预览扫描：首屏快 —— 少量文件 + 短间隔就派发第一轮', () => {
  const h = makeHarness()
  h.trigger.onProgress(4)
  assert.equal(h.calls.length, 0, '不足首轮阈值 5 个文件')
  h.advance(2_000)
  h.trigger.onProgress(5)
  assert.deepEqual(h.calls, ['scan@12000'], '5 个文件且满 2 秒即扫第一轮')
})

test('预览扫描：后续稀 —— 文件阈值与间隔逐次翻倍，间隔封顶', async () => {
  const h = makeHarness()
  let time = 0
  const trigger = createAdaptivePreviewScan({
    source: 'sync',
    everyFiles: 100,
    minIntervalMs: 20_000,
    isScanBusy: () => false,
    dispatch: () => {},
    now: () => time,
  })
  // 1) 首轮：5 个文件、2 秒
  time = 2_000
  trigger.onProgress(5)
  await flush()
  assert.equal(trigger.dispatchedCount(), 1)

  // 2) 第二轮需要 100 个新文件且 20 秒
  time = 10_000
  trigger.onProgress(100)
  assert.equal(trigger.dispatchedCount(), 1, '文件够了但时间不够')
  time = 22_000
  trigger.onProgress(105)
  await flush()
  assert.equal(trigger.dispatchedCount(), 2, '5+100=105 且满 20 秒')

  // 3) 第三轮需要 200 个新文件且 40 秒（间隔翻倍）
  time = 50_000
  trigger.onProgress(300)
  assert.equal(trigger.dispatchedCount(), 2, '文件够但 28 秒 < 40 秒')
  time = 62_000
  trigger.onProgress(305)
  await flush()
  assert.equal(trigger.dispatchedCount(), 3, '105+200=305 且满 40 秒')

  // 4) 第四轮需要 400 个新文件且 80 秒
  time = 140_000
  trigger.onProgress(700)
  assert.equal(trigger.dispatchedCount(), 3, '时间不够 80 秒')
  time = 142_000
  trigger.onProgress(705)
  await flush()
  assert.equal(trigger.dispatchedCount(), 4)
})

test('预览扫描：everyFiles=0 完全关闭；扫描在忙时跳过且不推进轮次', async () => {
  const off = makeHarness({ everyFiles: 0 })
  off.trigger.onProgress(10_000)
  assert.equal(off.calls.length, 0)

  const h = makeHarness()
  h.setBusy(true)
  h.advance(2_000)
  h.trigger.onProgress(5)
  assert.equal(h.calls.length, 0, '扫描在忙时跳过')
  h.setBusy(false)
  h.trigger.onProgress(6)
  assert.equal(h.calls.length, 1, '空闲后的下一次触发补上')
})

test('预览扫描：单飞 —— 派发未完成时不重复入队', async () => {
  let resolve!: () => void
  let count = 0
  const trigger = createAdaptivePreviewScan({
    source: 'import',
    everyFiles: 1,
    minIntervalMs: 0,
    isScanBusy: () => false,
    dispatch: () => {
      count += 1
      return new Promise<void>((r) => {
        resolve = r
      })
    },
    now: () => 0,
  })
  trigger.onProgress(5)
  await Promise.resolve()
  assert.equal(count, 1)
  trigger.onProgress(6)
  trigger.onProgress(7)
  assert.equal(count, 1, '上一轮未结束前不派发')
  resolve()
  await Promise.resolve()
  await Promise.resolve()
  trigger.onProgress(8)
  await Promise.resolve()
  assert.equal(count, 2)
})

test('预览扫描：测试参数 minIntervalMs=0 时首轮无需等待（兼容旧测试节奏）', () => {
  const h = makeHarness({ everyFiles: 20, minIntervalMs: 0 })
  h.trigger.onProgress(5)
  assert.equal(h.calls.length, 1)
})
