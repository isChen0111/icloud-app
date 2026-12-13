/**
 * 资产域：照片墙分页、详情、日期分组、搜索、批量删除。
 */
import type {
  AssetDetail,
  AssetDto,
  AssetInfo,
  AssetSource,
  AssetType,
  MonthGroup,
  PageResult,
  SearchResult,
} from '../types'
import { BASE, fetchWithTimeout, get } from './http.js'

/** 照片墙分页：游标续载（滚动）或 offset 跳页（日期定位） */
export function fetchAssets(
  opts: {
    cursor?: string | null
    offset?: number
    limit?: number
    source?: AssetSource
    type?: AssetType
  } = {},
): Promise<PageResult> {
  const limit = opts.limit ?? 120
  let q = `?limit=${limit}`
  if (opts.offset != null && opts.offset > 0) q += `&offset=${opts.offset}`
  else if (opts.cursor) q += `&cursor=${encodeURIComponent(opts.cursor)}`
  // 来源 / 类型筛选：缺省 = 全部（后端把 undefined / all 都当全部）；两者 AND 联动
  if (opts.source) q += `&source=${opts.source}`
  if (opts.type) q += `&type=${opts.type}`
  return get<PageResult>(`/assets${q}`)
}

/**
 * 单个资产详情 + 邻居 + 序号/总数。
 * 来源与类型都必须与照片墙同口径，否则详情前后翻页会跨筛选。
 */
export function fetchAsset(
  id: number,
  filter: { source?: AssetSource; type?: AssetType } = {},
): Promise<AssetDetail> {
  const parts: string[] = []
  if (filter.source) parts.push(`source=${filter.source}`)
  if (filter.type) parts.push(`type=${filter.type}`)
  return get<AssetDetail>(`/assets/${id}${parts.length ? `?${parts.join('&')}` : ''}`)
}

/** 资产信息（详情页「信息」面板：实时解析原文件 EXIF/ffprobe，低频） */
export function fetchAssetInfo(id: number): Promise<AssetInfo> {
  return get<AssetInfo>(`/assets/${id}/info`)
}
/** 年月分组（日期快速定位条数据源）；source 必须与照片墙一致，否则点月份会跳错位置 */
export function fetchDates(
  filter: { source?: AssetSource; type?: AssetType } = {},
): Promise<{ unit: string; items: MonthGroup[] }> {
  const parts: string[] = []
  if (filter.source) parts.push(`source=${filter.source}`)
  if (filter.type) parts.push(`type=${filter.type}`)
  return get(`/dates${parts.length ? `?${parts.join('&')}` : ''}`)
}

/** FTS5 搜索（文件名 / 日期子串，至少 3 字符；offset 跳页 = 匹配流照片墙化分页） */
export async function searchAssets(
  q: string,
  opts: { offset?: number; limit?: number; source?: AssetSource; type?: AssetType } = {},
): Promise<SearchResult> {
  const limit = opts.limit ?? 200
  let path = `/search?q=${encodeURIComponent(q)}&limit=${limit}`
  if (opts.offset != null && opts.offset > 0) path += `&offset=${opts.offset}`
  if (opts.source) path += `&source=${opts.source}`
  if (opts.type) path += `&type=${opts.type}`
  const res = await fetch(`${BASE}${path}`)
  if (!res.ok) {
    // R-18：后端对「索引/库文件损坏」返回 code=DB_CORRUPT + 可操作文案（如「请重建索引」），
    // 直接透出给用户，否则用户会把损坏当成「没搜到这个关键词」。
    // 其余失败沿用统一文案（搜索失败重试即可）。
    let message = '搜索失败，请重试'
    try {
      const body = (await res.json()) as { message?: string; error?: string }
      if (body.message) message = body.message
      else if (body.error) message = body.error
    } catch {
      // 响应不是 JSON（如代理返回的 HTML 错误页）→ 保留统一文案
    }
    throw new Error(message)
  }
  return res.json() as Promise<SearchResult>
}/** 批量删除资产（客户端删除：DB 行 + 缓存 + 磁盘源文件；可选同时删云端原片）
 * 详情页删除单张 = 传 [id]；照片墙多选删除 = 传选中集合 */
export interface DeleteAssetsResult {
  /** 已连 DB 记录一起删除的资产数 */
  deleted: number
  /** 云端确认删除的条数（deleteCloud=false 时恒为 0） */
  cloudDeleted: number
  missing: number
  /** 数据库记录未删除、源文件因权限/占用等原因未能删除的文件数（R-15：这些资产保留） */
  unlinkFail: number
  /** 删除失败明细（id 与文件路径），前端据此只从本地列表移除真正删掉的那些 */
  failed?: { id: number; path: string; code: string }[]
  /** 逐条的本地 / 云端结果，前端据此分项提示「哪几张没删干净、为什么」 */
  outcomes?: DeleteAssetOutcome[]
}

export interface DeleteAssetOutcome {
  id: number
  filename: string
  source: 'icloud' | 'import'
  local: 'deleted' | 'failed' | 'skipped'
  /**
   * skipped-local-missing = 本机副本不可信（不在 / 大小或 mtime 变了），
   * 后端**没有向云端发出删除请求**，本地文件与 DB 行都保留。
   * 与 failed 分开是因为它对用户的意义不同：这不是「删失败了」，是「本机这份对不上，先别动云端」。
   */
  cloud: 'deleted' | 'missing' | 'ambiguous' | 'failed' | 'skipped' | 'skipped-local-missing'
  note?: string
}

export function deleteAssets(ids: number[], deleteCloud = false): Promise<DeleteAssetsResult> {
  return fetch(`${BASE}/assets`, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids, deleteCloud }),
  }).then(async (r) => {
    if (!r.ok) {
      // 后端会返回可读文案（如「照片库扫描进行中，请稍候再删除照片」），优先透出
      let message = `API /assets DELETE → ${r.status}`
      try {
        const body = (await r.json()) as { error?: unknown }
        if (typeof body.error === 'string') message = body.error
      } catch {
        // 非 JSON 响应，用状态码兜底
      }
      throw new Error(message)
    }
    return r.json() as Promise<DeleteAssetsResult>
  })
}

export type { AssetDto }
