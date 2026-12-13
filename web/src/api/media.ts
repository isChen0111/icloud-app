/**
 * 媒体域：缩略图 / 视频流 / 封面的 URL 拼装，以及缩略图失败清单。
 *
 * 这个文件里最要紧的不是函数本身，是 URL 上的两个参数：
 *   rev = 内容版本-文件mtime（破一年强缓存）
 *   lib = 当前库 id（防「不同库同 id」撞车）
 * 两者的理由都写在下面各自的注释里，改之前先读一遍。
 */
import type { ThumbnailFailuresResult, ThumbSize } from '../types'
import { BASE, get, post } from './http.js'

export function fetchThumbnailFailures(): Promise<ThumbnailFailuresResult> {
  return get<ThumbnailFailuresResult>('/thumbnails/failed')
}

export function retryThumbnailFailures(
  selection: { ids: number[] } | { all: true },
): Promise<{ retried: number }> {
  return post('/thumbnails/retry', selection)
}

export function setThumbnailFailuresIgnored(
  selection: { ids: number[] } | { all: true },
  ignored: boolean,
): Promise<{ updated: number }> {
  return post('/thumbnails/ignore', { ...selection, ignored })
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
