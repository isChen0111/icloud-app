/**
 * useLazyImage 回归测试（B8）：锁住三条容易退化的边界。
 *
 * ① 离屏不请求：IntersectionObserver 只命中视口/预载区，未进入视口时不设置 src；
 * ② rev 现读与已加载后刷新：排队期间 rev 变化，真正派发时用新值；已加载后 rev 变化直接换 URL；
 * ③ 快速滚动/卸载取消：交给网格调度器的未派发请求在组件卸载时必须 cancel，离屏观察器要 disconnect。
 *
 * 调度器内部的快速拖动判速与队列由 gridThumbnailScheduler.test.ts 覆盖，这里只验证
 * useLazyImage 与调度器之间的契约：request -> load/cancel、onLoadFinished -> complete。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mount, type VueWrapper } from '@vue/test-utils'
import { defineComponent, h, nextTick, type PropType } from 'vue'
import { setThumbLibrary, thumbUrl } from '../api/client'
import { gridThumbnailSchedulerKey, type GridThumbnailScheduler } from './gridThumbnailScheduler'
import { useLazyImage } from './useLazyImage'

class FakeIntersectionObserver {
  readonly observed: Element[] = []
  readonly unobserved: Element[] = []
  disconnected = false
  readonly root: Element | Document | null
  readonly rootMargin: string
  readonly thresholds: ReadonlyArray<number>

  constructor(
    private readonly callback: IntersectionObserverCallback,
    options?: IntersectionObserverInit,
  ) {
    this.root = options?.root ?? null
    this.rootMargin = options?.rootMargin ?? '0px'
    this.thresholds =
      typeof options?.threshold === 'number' ? [options.threshold] : (options?.threshold ?? [0])
    observers.push(this)
  }

  observe(el: Element): void {
    this.observed.push(el)
  }

  unobserve(el: Element): void {
    this.unobserved.push(el)
  }

  disconnect(): void {
    this.disconnected = true
  }

  takeRecords(): IntersectionObserverEntry[] {
    return []
  }

  trigger(isIntersecting: boolean, el: Element | undefined = this.observed[0]): void {
    if (!el) throw new Error('IntersectionObserver 尚未 observe 元素')
    this.callback(
      [{ isIntersecting, target: el } as IntersectionObserverEntry],
      this as unknown as IntersectionObserver,
    )
  }
}

let observers: FakeIntersectionObserver[] = []
let wrappers: VueWrapper[] = []

const Harness = defineComponent({
  props: {
    assetId: { type: Number, default: 7 },
    size: { type: String as PropType<'grid' | 'detail'>, default: 'grid' },
    rev: { type: Number, default: 100 },
  },
  setup(props) {
    const { src, rootRef, onLoadFinished } = useLazyImage(props.assetId, props.size, () => props.rev)
    return () =>
      h('div', [
        h('div', { ref: rootRef, class: 'anchor' }),
        h('span', { class: 'src' }, src.value),
        h('button', { class: 'finish', onClick: onLoadFinished }),
      ])
  },
})

interface FakeScheduler {
  scheduler: GridThumbnailScheduler
  request: ReturnType<typeof vi.fn>
  complete: ReturnType<typeof vi.fn>
  cancel: ReturnType<typeof vi.fn>
  loads: Array<() => void>
}

function makeScheduler(): FakeScheduler {
  const loads: Array<() => void> = []
  const cancel = vi.fn()
  const request = vi.fn((_id: number, _el: HTMLElement, load: () => void) => {
    loads.push(load)
    return cancel
  })
  const complete = vi.fn()
  const scheduler: GridThumbnailScheduler = {
    request,
    onScroll: vi.fn(),
    complete,
    beginScrollbarDrag: vi.fn(),
    endScrollbarDrag: vi.fn(),
    prioritizeNextScroll: vi.fn(),
    setMaxConcurrentRequests: vi.fn(),
    dispose: vi.fn(),
  }
  return { scheduler, request, complete, cancel, loads }
}

function mountLazy(
  options: {
    scheduler?: GridThumbnailScheduler
    rev?: number
    size?: 'grid' | 'detail'
  } = {},
): VueWrapper {
  const global = options.scheduler
    ? {
        provide: { [gridThumbnailSchedulerKey]: options.scheduler } as Record<string, unknown>,
      }
    : undefined
  const wrapper = mount(Harness, {
    props: {
      rev: options.rev ?? 100,
      size: options.size ?? 'grid',
    },
    ...(global ? { global } : {}),
  })
  wrappers.push(wrapper)
  return wrapper
}

/** 挂载后等 rootRef 的 watch 建立观察器 */
async function mountAndObserve(
  options: {
    scheduler?: GridThumbnailScheduler
    rev?: number
    size?: 'grid' | 'detail'
  } = {},
): Promise<{ wrapper: VueWrapper; observer: FakeIntersectionObserver; anchor: Element }> {
  const wrapper = mountLazy(options)
  await nextTick()
  const observer = observers[observers.length - 1]
  if (!observer) throw new Error('未创建 IntersectionObserver')
  const anchor = wrapper.get('.anchor').element
  expect(observer.observed).toContain(anchor)
  return { wrapper, observer, anchor }
}

beforeEach(() => {
  observers = []
  vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver)
  setThumbLibrary(null)
})

afterEach(() => {
  for (const wrapper of wrappers) wrapper.unmount()
  wrappers = []
  vi.unstubAllGlobals()
})

describe('useLazyImage', () => {
  it('离屏时不设置 src、不向调度器请求；卸载时断开观察器', async () => {
    const fake = makeScheduler()
    const { wrapper, observer, anchor } = await mountAndObserve({ scheduler: fake.scheduler })

    expect(observer.rootMargin).toBe('300px 0px')
    expect(observer.thresholds).toEqual([0.01])

    observer.trigger(false, anchor)
    await nextTick()
    expect(fake.request).not.toHaveBeenCalled()
    expect(wrapper.get('.src').text()).toBe('')

    wrapper.unmount()
    expect(observer.disconnected).toBe(true)
  })

  it('进入视口后交给调度器，真正派发时才读取最新 rev', async () => {
    const fake = makeScheduler()
    const { wrapper, observer, anchor } = await mountAndObserve({
      scheduler: fake.scheduler,
      rev: 100,
    })

    observer.trigger(true, anchor)
    await nextTick()
    expect(fake.request).toHaveBeenCalledTimes(1)
    expect(fake.request.mock.calls[0]?.[0]).toBe(7)
    expect(fake.request.mock.calls[0]?.[1]).toBe(anchor)
    expect(observer.unobserved).toContain(anchor)
    expect(wrapper.get('.src').text()).toBe('')

    // 排队等待期间扫描完成重拉 DTO：rev 更新，但还没派发前不应提前改 src
    await wrapper.setProps({ rev: 200 })
    await nextTick()
    expect(wrapper.get('.src').text()).toBe('')

    fake.loads[0]!()
    await nextTick()
    expect(wrapper.get('.src').text()).toBe(thumbUrl(7, 'grid', 200))
  })

  it('已加载后 rev 变化直接换 URL，不等组件重建', async () => {
    const { wrapper, observer, anchor } = await mountAndObserve({ rev: 100 })

    observer.trigger(true, anchor)
    await nextTick()
    expect(wrapper.get('.src').text()).toBe(thumbUrl(7, 'grid', 100))

    await wrapper.setProps({ rev: 300 })
    await nextTick()
    expect(wrapper.get('.src').text()).toBe(thumbUrl(7, 'grid', 300))
  })

  it('detail 尺寸不经过网格调度器，进入视口直接加载', async () => {
    const fake = makeScheduler()
    const { wrapper, observer, anchor } = await mountAndObserve({
      scheduler: fake.scheduler,
      size: 'detail',
      rev: 42,
    })

    observer.trigger(true, anchor)
    await nextTick()
    expect(fake.request).not.toHaveBeenCalled()
    expect(wrapper.get('.src').text()).toBe(thumbUrl(7, 'detail', 42))
  })

  it('快速滚动/卸载时取消尚未派发的调度请求', async () => {
    const fake = makeScheduler()
    const { wrapper, observer, anchor } = await mountAndObserve({ scheduler: fake.scheduler })

    observer.trigger(true, anchor)
    await nextTick()
    expect(fake.request).toHaveBeenCalledTimes(1)

    wrapper.unmount()
    expect(fake.cancel).toHaveBeenCalledTimes(1)
  })

  it('图片加载结束通知调度器释放并发位', async () => {
    const fake = makeScheduler()
    const { wrapper, observer, anchor } = await mountAndObserve({ scheduler: fake.scheduler })

    observer.trigger(true, anchor)
    await nextTick()
    await wrapper.get('.finish').trigger('click')
    expect(fake.complete).toHaveBeenCalledTimes(1)
    expect(fake.complete).toHaveBeenCalledWith(7, anchor)
  })
})
