/**
 * ADR-0014 前端验收：资产列表合并更新不重挂载其他格子，缩略图只替换单格。
 *
 * 用真实的 GridItem + useLazyImage + assets store 跑一遍「后端新增一张最新照片」：
 *   - 旧格子对应的 DOM 节点与 <img> 节点必须原样复用（不重挂载、不清空 src）；
 *   - 只有新格子新建并开始自己的缩略图请求；
 *   - 单格 rev 变化时只换这一格的图片 URL，不触发列表刷新。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { defineComponent, h, nextTick } from 'vue'
import type { AssetDto, MonthGroup } from '../types'

vi.mock('vue-router', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/client')>()
  return { ...actual, fetchDates: vi.fn(), fetchAssets: vi.fn() }
})

import { fetchAssets, fetchDates, thumbUrl } from '../api/client'
import { useAssetStore } from '../stores/assets'
import GridItem from './GridItem.vue'

const mockFetchDates = vi.mocked(fetchDates)
const mockFetchAssets = vi.mocked(fetchAssets)

class FakeIntersectionObserver {
  private readonly callback: IntersectionObserverCallback

  constructor(callback: IntersectionObserverCallback) {
    this.callback = callback
  }

  observe(el: Element): void {
    this.callback(
      [{ isIntersecting: true, target: el } as IntersectionObserverEntry],
      this as unknown as IntersectionObserver,
    )
  }

  unobserve(): void {}

  disconnect(): void {}

  takeRecords(): IntersectionObserverEntry[] {
    return []
  }
}

function makeAsset(id: number, rev = 1000 + id): AssetDto {
  return {
    id,
    type: 'photo',
    filename: `IMG_${id}.jpg`,
    dateTaken: '2026-12-01T10:00:00+08:00',
    takenAtUtc: '2026-12-01T02:00:00.000Z',
    takenAtLocal: '2026-12-01T10:00:00+08:00',
    source: 'icloud',
    provenance: 'cloud',
    width: 100,
    height: 100,
    duration: null,
    orientation: null,
    gpsLat: null,
    gpsLon: null,
    rev,
  }
}

const baseProps = {
  width: 100,
  selected: false,
  selectOnly: () => {},
  toggleSelect: () => {},
  clearSelection: () => {},
}

let wrappers: VueWrapper[] = []

beforeEach(() => {
  setActivePinia(createPinia())
  vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver)
  mockFetchDates.mockReset()
  mockFetchAssets.mockReset()
})

afterEach(() => {
  for (const w of wrappers) w.unmount()
  wrappers = []
  vi.unstubAllGlobals()
})

describe('前端合并更新与单图替换', () => {
  it('单格 rev 变化只替换该格图片 URL，不重建组件', async () => {
    const asset = makeAsset(1, 1234)
    const wrapper = mount(GridItem, { props: { ...baseProps, asset } })
    wrappers.push(wrapper)
    await nextTick()

    const rootEl = wrapper.get('.grid-item').element
    const imgEl = wrapper.get('img').element
    expect(wrapper.get('img').attributes('src')).toBe(thumbUrl(1, 'grid', 1234))

    await wrapper.get('img').trigger('load')
    expect(wrapper.get('img').classes()).toContain('loaded')

    // 源文件被覆盖：rev 变了，但组件 key（asset.id）不变
    await wrapper.setProps({ asset: makeAsset(1, 5678) })
    await nextTick()

    expect(wrapper.get('.grid-item').element).toBe(rootEl)
    expect(wrapper.get('img').element).toBe(imgEl)
    expect(wrapper.get('img').attributes('src')).toBe(thumbUrl(1, 'grid', 5678))
  })

  it('合并刷新新增一张最新照片：旧格子的 DOM 与缩略图保持不变，只有新格子新建', async () => {
    let serverItems: AssetDto[] = [makeAsset(1), makeAsset(2)]
    let serverMonths: MonthGroup[] = [{ ym: '2026-12', label: '2026年12月', count: 2, offset: 0 }]
    mockFetchDates.mockImplementation(async () => ({ unit: 'month', items: serverMonths }))
    mockFetchAssets.mockImplementation(async (opts = {}) => {
      const offset = opts.offset ?? 0
      return {
        items: serverItems.slice(offset, offset + 120).map((a) => ({ ...a })),
        nextCursor: null,
        offset,
      }
    })

    const pinia = createPinia()
    setActivePinia(pinia)
    const store = useAssetStore()
    await store.init()
    await flushPromises()

    // 测试用最小照片墙：直接按 store 页序渲染带 key 的 GridItem（与 GridScroller 同 key 模型）
    const Harness = defineComponent({
      setup() {
        return () => {
          const items = store.getRange(0, store.totalCount) ?? []
          return h(
            'div',
            { class: 'wall' },
            items.map((asset) => h(GridItem, { key: asset.id, asset, ...baseProps })),
          )
        }
      },
    })
    const wrapper = mount(Harness, { global: { plugins: [pinia] } })
    wrappers.push(wrapper)
    await nextTick()

    const oldItems = wrapper.findAll('.grid-item')
    expect(oldItems).toHaveLength(2)
    const oldEl1 = oldItems[0]!.element
    const oldEl2 = oldItems[1]!.element
    const oldImg1 = oldItems[0]!.get('img').element
    const oldSrc1 = oldItems[0]!.get('img').attributes('src')

    // 后端新增一张最新照片（插在倒序流第 0 位）
    const oldA1 = store.pages.get(0)![0]!
    serverItems = [makeAsset(9, 999), ...serverItems]
    serverMonths = [{ ym: '2026-12', label: '2026年12月', count: 3, offset: 0 }]
    await store.refresh()
    await flushPromises()
    await nextTick()

    const merged = wrapper.findAll('.grid-item')
    expect(merged).toHaveLength(3)
    // 旧格子的 DOM 与 <img> 节点原样复用：没有被重挂载，也没有清空 src 重新请求
    expect(merged[1]!.element).toBe(oldEl1)
    expect(merged[2]!.element).toBe(oldEl2)
    expect(merged[1]!.get('img').element).toBe(oldImg1)
    expect(merged[1]!.get('img').attributes('src')).toBe(oldSrc1)
    // 新格子出现并开始自己的缩略图加载
    expect(merged[0]!.get('img').attributes('src')).toBe(thumbUrl(9, 'grid', 999))
    // 页缓存里旧 DTO 对象也被复用（合并而非整页替换）
    expect(store.pages.get(0)![1]).toBe(oldA1)
  })
})
