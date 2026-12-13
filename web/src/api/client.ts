/**
 * API 客户端
 *
 * 所有后端请求集中在这里，页面组件只调用这些函数。
 * 返回类型统一用 Promise<T>，失败抛错由调用方处理。
 */
import type {
  AssetDetail,
  AssetDto,
  AssetInfo,
  AssetSource,
  AssetType,
  AuthSession,
  CloudDiffApplyResult,
  CloudDiffGroup,
  CloudDiffItemsResult,
  CloudDiffStatusResult,
  DetailCacheStats,
  EnvInfo,
  ImportState,
  LibrariesResult,
  LibraryInfo,
  MonthGroup,
  MigrateCandidatesResult,
  MigratePrecheckReport,
  MigrateStatusResult,
  MigrateVerdict,
  PageResult,
  SearchResult,
  Stats,
  SyncState,
  SyncStateLite,
  ThumbnailFailuresResult,
  ThumbSize,
} from '../types'

const BASE = '/api'

/**
 * 请求超时（毫秒）。审查 C-18：fetch 默认没有超时，后端假死 / icloudpd spawn 挂住时
 * 请求会一直 pending，前端把「关闭弹窗」等动作 await 在它上面 → 只能刷新页面。
 * 这里给所有走 get/post 的请求加一个 AbortController 兜底超时。
 */
const REQUEST_TIMEOUT_MS = 20000

/** 带超时的 fetch：到点 abort，调用方 catch 到 AbortError（文案统一成「请求超时」） */
async function fetchWithTimeout(
  input: RequestInfo,
  init: RequestInit = {},
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<Response> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    return await fetch(input, { ...init, signal: init.signal ?? ctrl.signal })
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw new Error('请求超时，请稍后重试')
    }
    throw err
  } finally {
    clearTimeout(timer)
  }
}

async function get<T>(path: string): Promise<T> {
  const res = await fetchWithTimeout(`${BASE}${path}`)
  if (!res.ok) throw new Error(`API ${path} → ${res.status}`)
  return res.json() as Promise<T>
}

async function post<T>(path: string, body: unknown): Promise<T> {
  const res = await fetchWithTimeout(`${BASE}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!res.ok) {
    const error = (await res.json()) as { error?: unknown }
    throw new Error(typeof error.error === 'string' ? error.error : `API ${path} → ${res.status}`)
  }
  return res.json() as Promise<T>
}

/**
 * 带自定义超时的 POST。
 *
 * 为什么需要：全局 20s 超时是给普通接口的兜底，而「视频迁移预检」要跑一次 icloudpd
 * 云端核對（百级条目实测分钟级）。沿用 20s 会让前端在云端正常工作时误报「请求超时」。
 */
async function postWithTimeout<T>(path: string, body: unknown, timeoutMs: number): Promise<T> {
  const res = await fetchWithTimeout(
    `${BASE}${path}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
    timeoutMs,
  )
  if (!res.ok) {
    const error = (await res.json().catch(() => ({}))) as { error?: unknown }
    throw new Error(typeof error.error === 'string' ? error.error : `API ${path} → ${res.status}`)
  }
  return res.json() as Promise<T>
}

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

/** 库统计（也返回扫描进度） */
export function fetchStats(): Promise<Stats> {
  return get<Stats>('/stats')
}

/**
 * 运行环境能力位：本机访问才有「本机迁移」（后端直读本机磁盘）。
 * 远程访问时后端还会对 scan 接口直接 403，这里只是用来提前收起入口。
 */
export function fetchEnv(): Promise<EnvInfo> {
  return get<EnvInfo>('/env')
}

export function fetchThumbnailFailures(): Promise<ThumbnailFailuresResult> {
  return get<ThumbnailFailuresResult>('/thumbnails/failed')
}

export function retryThumbnailFailures(selection: { ids: number[] } | { all: true }): Promise<{ retried: number }> {
  return post('/thumbnails/retry', selection)
}

export function setThumbnailFailuresIgnored(
  selection: { ids: number[] } | { all: true },
  ignored: boolean,
): Promise<{ updated: number }> {
  return post('/thumbnails/ignore', { ...selection, ignored })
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
}

/**
 * 缩略图内容版本号（cache-busting）
 *
 * 为什么需要：缩略图接口响应头为 `Cache-Control: public, max-age=31536000`
 * （一年强缓存）。缩略图内容一旦因生成参数修复/缓存重建而变化，浏览器仍会
 * 命中旧缓存、永远不重新请求——URL 相同则旧内容不可见。
 *
 * 规则：**任何改变缩略图内容的变更后 +1**（生成参数、解码链路、缓存重建等）；
 * 不改变内容的改动（如仅调响应头）不需要 bump。bump 后旧 URL 自动失效，
 * 浏览器重新拉取，新 URL 继续享受长缓存。
 *
 * 版本历史：
 *  - v1 初始
 *  - v2 2026-09-08：修复早期 JPG 竖拍照片缩略图方向错误（sharp 构造选项
 *    rotate:true 失效 → 横图缓存；代码已改链式 .rotate() 并重建服务器缓存，
 *    但浏览器旧横图被一年强缓存锁定，bump 强制重新拉取）
 *  - v3 2026-09-21：保留输入媒体 ICC 色彩配置，避免广色域照片转 WebP 后
 *    颜色变淡；服务端同步重建缩略图缓存
 *
 * 注意：此常量只表达「生成链路版本」，单个源文件被覆盖由其 file_mtime 表达。
 * 最终 URL 的 rev 参数由 revParam() 拼成 "内容版本-文件mtime"（见下），
 * 二者任一变化都会使 URL 变化——不要让调用点直接传 THUMB_REV 覆盖 mtime
 * （2026-10-07 体检修复：旧实现两套逻辑并存，漏传的调用点悄悄降级为默认值，
 * 导致详情预取永不命中、视频封面与内容 bump 机制失效）。
 */
const THUMB_REV = 3

/**
 * 拼缓存版本参数：格式 "内容版本-文件mtime"，如 "3-1700000000123"。
 * - 内容版本 bump（生成参数/解码链路变化）→ 全部资产 URL 变化
 * - 文件 mtime 变化（源文件被覆盖）→ 该资产 URL 变化
 * 后端不读 rev（thumb.ts 只按 id+size 出图），rev 纯粹是浏览器缓存键。
 */
function revParam(mtime: number): string {
  return `${THUMB_REV}-${mtime}`
}

/**
 * 缩略图 / 视频封面的**库作用域**（URL 上的 `lib` 参数）。
 *
 * 为什么必须有：`/api/thumb/:id` 只按资产 id 查库，而 id 是**库内自增**——
 * 不同库里同一个 id 指向完全不同的照片，响应却按同一个 URL 进浏览器缓存。
 * 只要两个库在同一个 id 上撞了同一个 rev，就会拿库 A 的缩略图显示库 B 的照片。
 * 这不是理论风险：同批数据导进多个库时 mtime 被 `preserveTimestamps` 原样保留、
 * 扫描顺序又一致 → id 与 rev 成片命中。
 *
 * 由 tasks store 在每次 `/api/stats` 落地时写入；`null`（还没拿到库信息）时**不带**该参数，
 * 后端据此跳过校验——宁可退回旧的共享缓存，也不能因为拿不到库 id 让整面墙 404。
 */
let thumbLibraryId: number | null = null

/** 写入当前激活库 id（null = 未知，退回不带库作用域的旧行为） */
export function setThumbLibrary(id: number | null): void {
  thumbLibraryId = id
}

/** lib 片段：已知库才拼 */
function libParam(): string {
  return thumbLibraryId === null ? '' : `&lib=${thumbLibraryId}`
}

/** 缩略图 URL（网格/详情/占位）；mtime = 资产 file_mtime（未知时传 0） */
export function thumbUrl(id: number, size: ThumbSize = 'grid', mtime: number = 0): string {
  return `${BASE}/thumb/${id}?size=${size}&rev=${revParam(mtime)}${libParam()}`
}

/** 视频流 URL（Range 由浏览器自动带）。
 *  不带 lib：流式播放不进 http 缓存，且切库时中断播放是预期行为，多一个参数只会
 *  让「库 id 未知」的边界情况把正在播的视频打成 404。 */
export function videoStreamUrl(id: number): string {
  return `${BASE}/video/${id}/stream`
}

/** 视频封面 URL（size=detail 用于详情页播放前的大封面；mtime 同缩略图机制：源视频覆盖后强制刷新长缓存） */
export function videoPosterUrl(id: number, size: ThumbSize = 'grid', mtime: number = 0): string {
  return `${BASE}/video/${id}/poster?size=${size}&rev=${revParam(mtime)}${libParam()}`
}

/** 批量删除资产（客户端删除：DB 行 + 缓存 + 磁盘源文件；可选同时删云端原片）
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

/* ============ P0 照片库（icloudpd 同步） ============ */

/** 库列表（account 脱敏） */
export function fetchLibraries(): Promise<LibrariesResult> {
  return get<LibrariesResult>('/libraries')
}

/** 新建照片库并激活（首次引导「设置库名」步骤） */
export function createLibrary(name: string): Promise<{ ok: boolean; library: LibraryInfo; note?: string }> {
  return post('/libraries', { name })
}

/** 切换激活库（热切换：停旧库资源 → 重扫新库） */
export function switchLibrary(id: number): Promise<{ ok: boolean; activeId: number; unchanged?: boolean }> {
  return fetch(`${BASE}/libraries/${id}/active`, { method: 'PATCH' }).then(async (r) => {
    if (!r.ok) {
      const error = (await r.json()) as { error?: unknown }
      throw new Error(typeof error.error === 'string' ? error.error : `API /libraries/${id}/active → ${r.status}`)
    }
    return r.json() as Promise<{ ok: boolean; activeId: number; unchanged?: boolean }>
  })
}

/** 更新单库参数：untilFound（增量连续 N 个已存在则停）/ recentLimit（0=全量不限）/ detailCacheDays（0=永不清理） */
export function updateLibraryConfig(
  id: number,
  patch: { untilFound?: number; recentLimit?: number; detailCacheDays?: number },
): Promise<{
  ok: boolean
  config: { untilFound: number; recentLimit: number; detailCacheDays: number }
}> {
  return fetch(`${BASE}/libraries/${id}/config`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  }).then(async (r) => {
    if (!r.ok) {
      const error = (await r.json()) as { error?: unknown }
      throw new Error(typeof error.error === 'string' ? error.error : `API /libraries/${id}/config → ${r.status}`)
    }
    return r.json() as Promise<{
      ok: boolean
      config: { untilFound: number; recentLimit: number; detailCacheDays: number }
    }>
  })
}

/**
 * 删除照片库（仅本地；云端 iCloud 原片不受影响）。
 * removePhotos=true 时连同本地已下载照片副本一起删，否则仅删注册 + 缓存。
 */
export function deleteLibrary(
  id: number,
  removePhotos: boolean,
): Promise<{ ok: boolean; activeId: number | null; remaining: number }> {
  return fetch(`${BASE}/libraries/${id}`, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ removePhotos }),
  }).then(async (r) => {
    if (!r.ok) {
      const error = (await r.json()) as { error?: unknown }
      throw new Error(typeof error.error === 'string' ? error.error : `API /libraries/${id} DELETE → ${r.status}`)
    }
    return r.json() as Promise<{ ok: boolean; activeId: number | null; remaining: number }>
  })
}

/** 启动认证（auth-only；返回会话，前端轮询 fetchAuth） */
export function startAuth(libraryId: number, username: string): Promise<{ ok: boolean; auth: AuthSession }> {
  return post('/auth', { libraryId, username })
}

/** 喂入密码 / 验证码 */
export function sendAuthInput(value: string): Promise<{ ok: boolean; auth: AuthSession }> {
  return post('/auth/input', { value })
}

/** 查询认证会话状态（轮询） */
export function fetchAuth(): Promise<{ auth: AuthSession | null }> {
  return get('/auth')
}

/** 取消认证 */
export function cancelAuth(): Promise<{ ok: boolean }> {
  return fetchWithTimeout(`${BASE}/auth/cancel`, { method: 'POST' }).then((r) => r.json())
}

/** 启动同步任务（kind: full 全量拉取 / inc 增量同步） */
export function startSync(
  libraryId: number,
  kind: 'full' | 'inc',
): Promise<{ ok: boolean; sync: SyncStateLite }> {
  return post(`/library/${libraryId}/sync`, { kind })
}

/** 同步任务状态（轮询；不含日志，日志只在 /api/stats 里带回） */
export function fetchSync(libraryId: number): Promise<{ sync: SyncStateLite }> {
  return get(`/library/${libraryId}/sync`)
}

/** 取消同步任务 */
export function cancelSync(libraryId: number): Promise<{ ok: boolean; sync: SyncStateLite }> {
  return fetch(`${BASE}/library/${libraryId}/sync`, { method: 'DELETE' }).then((r) => r.json())
}

/* ============ 导入本地照片目录 ============ */

/** 本机迁移：后端运行机器的本地目录 → 复制/移动进 import/ */
export function startLocalImport(
  libraryId: number,
  path: string,
  mode: 'copy' | 'move',
): Promise<{ ok: boolean; import: ImportState }> {
  return post(`/libraries/${libraryId}/import/scan`, { path, mode })
}

/** 查询导入进度（ImportDialog 2s 轮询） */
export function fetchImport(libraryId: number): Promise<{ import: ImportState }> {
  return get(`/libraries/${libraryId}/import`)
}

/** 取消导入 */
export function cancelImport(libraryId: number): Promise<{ ok: boolean; import: ImportState }> {
  return fetch(`${BASE}/libraries/${libraryId}/import`, { method: 'DELETE' }).then((r) => r.json())
}

/**
 * 上传导入：整文件夹上传（webkitdirectory 选的 File[]，携带 webkitRelativePath）。
 *
 * 用 XMLHttpRequest 而非 fetch——fetch 不支持上传进度（upload.onprogress），
 * 大文件上传需要进度条反馈。filename 用 file.webkitRelativePath，后端据此还原相对目录结构。
 */
export function uploadImport(
  libraryId: number,
  files: File[],
  onProgress: (pct: number) => void,
  signal: AbortSignal,
): Promise<{ ok: boolean; import: ImportState }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('POST', `${BASE}/libraries/${libraryId}/import/upload`)
    xhr.responseType = 'json'

    const totalBytes = files.reduce((sum, f) => sum + f.size, 0)
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && totalBytes > 0) {
        onProgress(Math.min(100, Math.round((e.loaded / totalBytes) * 100)))
      }
    }
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(xhr.response as { ok: boolean; import: ImportState })
      } else {
        const body = xhr.response as { error?: string } | null
        reject(new Error(body?.error ?? `上传失败（${xhr.status}）`))
      }
    }
    xhr.onerror = () => reject(new Error('上传请求失败，请检查网络'))
    xhr.onabort = () => reject(new Error('上传已取消'))
    signal.addEventListener('abort', () => xhr.abort())

    const form = new FormData()
    const mtimes: Record<string, number> = {}
    for (const f of files) {
      const rel = f.webkitRelativePath || f.name
      form.append('files', f, rel)
      mtimes[rel] = f.lastModified
    }
    // 附带每个文件的 lastModified（毫秒），后端据此回设 mtime，避免无 EXIF 文件日期错到上传当天
    form.append('mtimes', JSON.stringify(mtimes))
    xhr.send(form)
  })
}

/* ============ 云端对齐检查（只清理本地 icloud，绝不写云端） ============ */

/** DELETE + JSON body：Fastify 支持 DELETE 带 body，这里统一处理错误文案 */
async function del<T>(path: string, body: unknown): Promise<T> {
  const res = await fetchWithTimeout(`${BASE}${path}`, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  })
  if (!res.ok) {
    let message = `API ${path} DELETE → ${res.status}`
    try {
      const payload = (await res.json()) as { error?: unknown }
      if (typeof payload.error === 'string') message = payload.error
    } catch {
      // 非 JSON 响应用状态码兜底
    }
    throw new Error(message)
  }
  return res.json() as Promise<T>
}

/** 任务状态 + 最近报告摘要（运行中 1s 轮询） */
export function fetchCloudDiffState(): Promise<CloudDiffStatusResult> {
  return get('/clouddiff/state')
}

/** 启动对比（409 时抛出后端文案，如「同步任务执行中…」） */
export function startCloudDiff(): Promise<{ ok: boolean; runId?: string; state: unknown }> {
  return post('/clouddiff/scan', {})
}

export function cancelCloudDiff(): Promise<{ ok: boolean }> {
  return fetchWithTimeout(`${BASE}/clouddiff/scan`, { method: 'DELETE' }).then((r) => r.json())
}

/** 分组分页（一次 100 条，避免几千项塞进 DOM） */
export function fetchCloudDiffItems(
  runId: string,
  group: CloudDiffGroup,
  opts: { offset?: number; limit?: number } = {},
): Promise<CloudDiffItemsResult> {
  const offset = opts.offset ?? 0
  const limit = opts.limit ?? 100
  return get(`/clouddiff/items?runId=${encodeURIComponent(runId)}&group=${group}&offset=${offset}&limit=${limit}`)
}

/** 某组全部 id（「全选本组」用；localOnly 才有意义） */
export function fetchCloudDiffIds(
  runId: string,
  group: CloudDiffGroup,
): Promise<{ runId: string; ids: number[]; bytes: number }> {
  return get(`/clouddiff/ids?runId=${encodeURIComponent(runId)}&group=${group}`)
}

/** 执行清理：直接删掉选中的本地副本（服务端会再次校验白名单 + size/mtime） */
export function applyCloudDiff(runId: string, ids: number[]): Promise<CloudDiffApplyResult> {
  return post('/clouddiff/apply', { runId, ids })
}

/* ============ 视频迁移（iCloud 瘦身） ============ */

/** 候选（按容量降序；minSize 单位 MB，只接受后端白名单里的档位） */
export function fetchMigrateCandidates(minSize = 0, limit = 100): Promise<MigrateCandidatesResult> {
  return get(`/migrate/candidates?minSize=${minSize}&limit=${limit}`)
}

/** 预检：云端 dry-run，只读。可能要跑一两分钟，调用方要给「正在核对云端」的等待态 */
export function precheckMigrate(ids: number[]): Promise<{ ok: boolean; report: MigratePrecheckReport }> {
  // 预检要跑一次 icloudpd，20s 的全局超时不够，单独放宽到 5 分钟
  return postWithTimeout('/migrate/precheck', { ids }, 5 * 60_000)
}

/**
 * 执行（删云端 + 搬本地）：立即返回 batchId，进度靠轮询。
 *
 * 不再传 runId：准入条件改成后端「每个 id 都有新鲜预检结论」，
 * 这样用户可以分几次预检、最后一起执行。
 */
export function applyMigrate(ids: number[]): Promise<{ ok: boolean; batchId: string }> {
  return post('/migrate/apply', { ids })
}

/** 逐条预检结论（重开窗口恢复徽标，避免整批重跑） */
export function fetchMigrateVerdicts(): Promise<{
  libraryId: number
  updatedAt: number | null
  items: { id: number; kind: MigrateVerdict; detail?: string; at: number }[]
}> {
  return get('/migrate/verdicts')
}

/** 停止（云端已删的条目仍会搬完） */
export function cancelMigrateApply(): Promise<{ ok: boolean }> {
  return del('/migrate/apply', {})
}

/**
 * 补搬：把「云端已删、本地没搬成」的条目搬进导入目录，完全不碰云端。
 * 不需要参数——条目由服务端从台账算出来（前端不该有机会指定任意 assetId）。
 */
export function moveMigrateFixups(): Promise<{ ok: boolean; batchId: string; skipped: number }> {
  return post('/migrate/fixups/move', {})
}

export function fetchMigrateState(): Promise<MigrateStatusResult> {
  return get('/migrate/state')
}

/* ============ 详情大图缓存治理 ============ */

/** 统计（张数 / 字节 / 保留天数）。随库变化，所以调用方要在切库后重新拉。 */
export function fetchDetailCacheStats(): Promise<DetailCacheStats> {
  return get('/thumb-cache/detail')
}

/**
 * 立即清理详情大图缓存。
 *
 * `all: true` 用于「永不自动清理」档位：那时按保留期没有可删对象，
 * 后端会把窗口收到 1 天（今天打开过的仍保留），等价于「清掉其余所有」。
 */
export function cleanupDetailCache(
  opts: { all?: boolean } = {},
): Promise<{
  removed: number
  freedBytes: number
  failed: number
  retainDays: number
  all: boolean
  after: DetailCacheStats
}> {
  return post('/thumb-cache/detail/cleanup', { all: opts.all === true })
}
