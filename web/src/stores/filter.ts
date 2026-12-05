/**
 * Pinia Store：照片墙筛选（来源 × 类型，两个维度 AND 联动）
 *
 * 来源：全部 / 仅 iCloud / 仅导入
 * 类型：全部 / 实况 / 视频 / 普通图片
 *
 * 为什么独立成 store 而不是 GridView 的局部 ref：
 *   ① 详情页前后翻页要用同一个口径（否则「筛了 iCloud，详情却翻到导入照片」）；
 *   ② assets / search 两个数据源都要读它；
 *   ③ 需要跨刷新持久化（用户下次打开还是上次的选择）。
 *
 * 两个维度**互相独立、同时生效**：比如「iCloud + 实况」= 云端的实况照片。
 * 各自选「全部」就等于该维度不参与过滤，所以最省事的组合（两个都全部）与
 * 引入筛选之前的默认行为完全一致。
 *
 * `all` 在请求层被翻译成「不带该参数」，而不是 `source=all`：
 * 后端两个都接受，但不传能让缓存的 URL 保持最短，也避免多一种组合。
 */
import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import type { AssetSource, AssetType, SourceFilter, TypeFilter } from '../types'

const SOURCE_KEY = 'icloud-app-source-filter'
const TYPE_KEY = 'icloud-app-type-filter'

function readSource(): SourceFilter {
  try {
    const value = localStorage.getItem(SOURCE_KEY)
    return value === 'icloud' || value === 'import' ? value : 'all'
  } catch {
    return 'all'
  }
}

function readType(): TypeFilter {
  try {
    const value = localStorage.getItem(TYPE_KEY)
    return value === 'photo' || value === 'video' || value === 'live' ? value : 'all'
  } catch {
    return 'all'
  }
}

function write(key: string, value: string): void {
  try {
    localStorage.setItem(key, value)
  } catch {
    // 隐私模式 / 存储被拒：内存里生效即可，不影响浏览
  }
}

export const useFilterStore = defineStore('filter', () => {
  const source = ref<SourceFilter>(readSource())
  const type = ref<TypeFilter>(readType())

  /** 请求层用：all → undefined（不带参数） */
  const apiSource = computed<AssetSource | undefined>(() =>
    source.value === 'all' ? undefined : source.value,
  )
  const apiType = computed<AssetType | undefined>(() =>
    type.value === 'all' ? undefined : type.value,
  )

  function setSource(next: SourceFilter): void {
    source.value = next
    write(SOURCE_KEY, next)
  }

  function setType(next: TypeFilter): void {
    type.value = next
    write(TYPE_KEY, next)
  }

  /**
   * 切库时两个维度都回到「全部」：新库的来源与类型构成未知，
   * 沿用旧筛选容易让人以为照片丢了。
   */
  function reset(): void {
    setSource('all')
    setType('all')
  }

  return { source, type, apiSource, apiType, setSource, setType, reset }
})
