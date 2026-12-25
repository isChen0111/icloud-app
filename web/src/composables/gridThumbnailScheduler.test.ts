/**
 * 网格缩略图调度器的单测（阶段 5-1 收尾）
 *
 * 它是「三层防线」里的前端那层：外层 IntersectionObserver 只负责粗略触发，
 * 真正的取舍在这里 —— 并发上限、可见与距离排序、预载区边界、快速拖动时跳过中间区域。
 * 这些逻辑全靠 `getBoundingClientRect`，而 jsdom 没有布局，所以矩形一律用假数据喂，
 * 断言的是**调用顺序与次数**：
 *
 *   ① 并发上限满了必须排队，`complete` 之后补发下一个（否则滚动到哪儿都只剩骨架）；
 *   ② 视口外的元素只在预载 margin 内触发，出了 margin 一次都不许发；
 *   ③ 可见的优先于预载区的，同档按距离近的优先（顺序错了就是「先加载看不见的」）；
 *   ④ 快速拖动期间不派发，松手 180ms 后按最终视口全量补（防请求风暴）；
 *   ⑤ dispose 之后定时器与队列都不许再动（P2-14 那个卸载后仍触发的坑）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createGridThumbnailScheduler, type GridThumbnailScheduler } from './gridThumbnailScheduler'

const VIEWPORT = 600
const MARGIN = 400
/** sinon 的假 rAF 是 16ms 一帧 */
const FRAME = 16

function stubRect(el: HTMLElement, top: number, bottom: number): HTMLElement {
  el.getBoundingClientRect = () =>
    ({
      top,
      bottom,
      height: bottom - top,
      left: 0,
      right: 100,
      width: 100,
      x: 0,
      y: top,
      toJSON: () => ({}),
    }) as DOMRect
  return el
}

function makeCell(top: number, bottom = top + 100): HTMLElement {
  const el = stubRect(document.createElement('div'), top, bottom)
  document.body.appendChild(el)
  return el
}

describe('gridThumbnailScheduler', () => {
  let scroller: HTMLElement
  let prefetch: number
  let scheduler: GridThumbnailScheduler
  let loaded: number[]

  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'Date', 'requestAnimationFrame', 'cancelAnimationFrame'],
    })
    document.body.innerHTML = ''
    loaded = []
    prefetch = MARGIN
    scroller = stubRect(document.createElement('div'), 0, VIEWPORT)
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: VIEWPORT })
    scroller.scrollTop = 0
    document.body.appendChild(scroller)
    scheduler = createGridThumbnailScheduler(
      () => scroller,
      () => prefetch,
      2,
    )
  })

  afterEach(() => {
    scheduler.dispose()
    vi.useRealTimers()
    document.body.innerHTML = ''
  })

  /** 跑一帧（rAF 合并的 pump 在这一帧里真正执行） */
  async function frame(): Promise<void> {
    await vi.advanceTimersByTimeAsync(FRAME)
  }

  function request(id: number, el: HTMLElement): () => void {
    return scheduler.request(id, el, () => loaded.push(id))
  }

  it('并发上限满则排队，complete 后补发下一个', async () => {
    const a = makeCell(0)
    const b = makeCell(100)
    const c = makeCell(200)
    request(1, a)
    request(2, b)
    request(3, c)

    await frame()
    expect(loaded).toEqual([1, 2])

    scheduler.complete(1, a)
    await frame()
    expect(loaded).toEqual([1, 2, 3])
  })

  it('预载 margin 内触发，出了 margin 一次都不发', async () => {
    const inMargin = makeCell(VIEWPORT + MARGIN - 100) // bottom = 视口底 + margin，仍算预载
    const beyond = makeCell(VIEWPORT + MARGIN + 1) // top 超出预载区
    request(1, inMargin)
    request(2, beyond)

    await frame()
    expect(loaded).toEqual([1])
  })

  it('滚出预载区的待加载项不会被丢弃：滚回来后重新派发（滚动取消恢复）', async () => {
    const el = makeCell(VIEWPORT + MARGIN + 300) // 远离视口，暂不加载
    request(1, el)
    await frame()
    expect(loaded).toEqual([])

    // 用户滚回这一格的可视范围 → 下一帧恢复派发，无需重新注册
    stubRect(el, 50, 150)
    scheduler.onScroll()
    await frame()
    expect(loaded).toEqual([1])
  })

  it('可见的优先于预载区的；同档按距离近的优先', async () => {
    scheduler.setMaxConcurrentRequests(1)
    // 先注册远的，再注册可见的：顺序必须由几何决定，而不是注册先后
    const far = makeCell(800, 900) // 预载区内，距离视口底 200
    const visible = makeCell(100)
    request(1, far)
    request(2, visible)
    await frame()
    expect(loaded).toEqual([2])

    scheduler.complete(2, visible)
    await frame()
    expect(loaded).toEqual([2, 1])
  })

  it('同档（都不可见）按距离近的优先', async () => {
    scheduler.setMaxConcurrentRequests(1)
    const farther = makeCell(950, 1000) // 距离视口底 350
    const nearer = makeCell(650, 750) // 距离视口底 50
    request(1, farther)
    request(2, nearer)
    await frame()
    expect(loaded).toEqual([2])
  })

  it('元素已被移出文档就不再派发（并从队列里清掉）', async () => {
    const el = makeCell(0)
    request(1, el)
    el.remove()

    await frame()
    expect(loaded).toEqual([])

    // 清掉之后不会占名额：新来的元素第一帧就能发
    request(2, makeCell(0))
    await frame()
    expect(loaded).toEqual([2])
  })

  it('未派发前取消：不加载；已派发后取消：释放名额并补发下一个', async () => {
    const a = makeCell(0)
    const b = makeCell(100)
    const c = makeCell(200)

    const releaseA = request(1, a)
    const releaseB = request(2, b)
    request(3, c)
    releaseA() // 还没跑第一帧，直接撤掉
    await frame()
    expect(loaded).toEqual([2, 3])

    // 已派发的那个撤掉后，名额要回到池子里
    releaseB()
    request(4, makeCell(300))
    await frame()
    expect(loaded).toEqual([2, 3, 4])
  })

  it('并发上限调大后立即补发；非法值夹到 1', async () => {
    const cells = [makeCell(0), makeCell(100), makeCell(200)]
    cells.forEach((el, i) => request(i + 1, el))
    await frame()
    expect(loaded).toEqual([1, 2])

    scheduler.setMaxConcurrentRequests(3)
    await frame()
    expect(loaded).toEqual([1, 2, 3])

    // 调小不回收在飞的：上限夹到 1 时已经在跑的两个照旧跑完
    scheduler.setMaxConcurrentRequests(0)
    scheduler.complete(1, cells[0])
    request(4, makeCell(300))
    await frame()
    expect(loaded).toEqual([1, 2, 3])

    // 等在飞的都结束，才轮得到排队那个
    scheduler.complete(2, cells[1])
    scheduler.complete(3, cells[2])
    await frame()
    expect(loaded).toEqual([1, 2, 3, 4])
  })

  it('dispose 清空队列：之后的滚动与完成都不再加载', async () => {
    request(1, makeCell(0))
    scheduler.dispose()

    scheduler.onScroll()
    await vi.advanceTimersByTimeAsync(1000)
    expect(loaded).toEqual([])
  })

  it('慢速拖动：拖起即按当前位置加载', async () => {
    const cell = makeCell(0)
    scheduler.beginScrollbarDrag()
    scroller.scrollTop = 50
    scheduler.onScroll()
    request(1, cell)

    await frame()
    expect(loaded).toEqual([1])
  })

  it('快速拖动：250ms 判速后停止派发，松手 180ms 后补上', async () => {
    scheduler.beginScrollbarDrag()
    scroller.scrollTop = VIEWPORT // 一屏的位移 > 20% 屏高，判为快拖

    await vi.advanceTimersByTimeAsync(250)

    const cell = makeCell(0)
    request(1, cell)
    scheduler.onScroll()
    await frame()
    expect(loaded).toEqual([])

    scheduler.endScrollbarDrag()
    await vi.advanceTimersByTimeAsync(180) // settle 缓冲到期
    await frame() // 到期后才排的那一帧
    expect(loaded).toEqual([1])
  })

  it('快速拖动中主动「优先当前视口」（跳转/搜索）立刻派发', async () => {
    scheduler.beginScrollbarDrag()
    scroller.scrollTop = VIEWPORT
    await vi.advanceTimersByTimeAsync(250)

    const cell = makeCell(0)
    request(1, cell)
    scheduler.prioritizeNextScroll()
    await frame()
    expect(loaded).toEqual([1])
  })
})
