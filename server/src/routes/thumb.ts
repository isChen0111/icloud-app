/**
 * 缩略图路由
 *
 * GET /api/thumb/:id?size=grid|detail
 *   - 懒生成：缓存不存在 → 现场生成（sharp/ffmpeg）→ 写盘
 *   - 长缓存：缩略图路径含资产 id，可安全长缓存（max-age 1 年）；不用 immutable，
 *     留刷新协商通道（见下方修复注释）
 *   - ETag：基于文件 mtime+size 的弱校验，省重复传输
 *   - `private` 而不是 `public`（2026-12-15）：这些图属于**某个账号的库**，不是公开资源。
 *     `public` 的语义是「任何中间缓存都可以存一份再发给别人」——家里直连路由器时没有
 *     中间缓存，看不出差别；但一旦有人用群晖反代 / Cloudflare 之类挂在前面，共享缓存
 *     就可能把 A 的缩略图发给 B。`private` 只禁中间缓存，浏览器自己的缓存照旧，
 *     看图的体验与流量都不变。
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import fs from 'node:fs'
import { getCurrentLibrary } from '../context.js'
import { getDb } from '../db/index.js'
import {
  promoteQueuedThumbnail,
  registerThumbnailCancelled,
  runInteractiveThumbnail,
} from '../pipeline/queue.js'
import {
  ensureThumbnail,
  ensureSize,
  isCacheUsable,
  thumbCachePath,
  type ThumbSize,
} from '../pipeline/thumbnails.js'
import { touchDetailCache } from '../pipeline/detailCache.js'

const VALID_SIZES = new Set<ThumbSize>(['grid', 'detail'])

/**
 * F-02 轻量版：客户端连接是否已断开。
 * 快速滚动时虚拟列表销毁离屏图片组件，浏览器可能已中止/关闭请求连接；
 * 任务从队列取出、真正开始生成前检查一次，断开则跳过生成（不白占队列资源）。
 * req.raw.destroyed 在连接关闭后为 true；req.raw.aborted 兼容旧语义。
 */
function clientDisconnected(req: FastifyRequest): boolean {
  return req.raw.destroyed || req.raw.aborted
}

/** 可用的缓存文件信息：存在、是普通文件且非 0 字节 */
function usableStat(filePath: string): fs.Stats | null {
  try {
    const st = fs.statSync(filePath)
    return st.isFile() && st.size > 0 ? st : null
  } catch {
    return null
  }
}

/**
 * 缓存命中直出：打开文件后 fstat 再算 ETag，避免「stat 后文件被清」造成 500。
 * 返回 false 表示打开失败/文件已不可用（未写任何响应头），调用方可退回生成队列。
 */
function serveThumbFile(req: FastifyRequest, reply: FastifyReply, filePath: string): FastifyReply | null {
  let fd: number
  let fileStat: fs.Stats
  try {
    fd = fs.openSync(filePath, 'r')
    fileStat = fs.fstatSync(fd)
    if (!fileStat.isFile() || fileStat.size <= 0) {
      fs.closeSync(fd)
      return null
    }
  } catch {
    return null
  }
  const etag = `"${fileStat.size.toString(16)}-${fileStat.mtimeMs.toString(16)}"`
  if (req.headers['if-none-match'] === etag) {
    fs.closeSync(fd)
    return reply.code(304).send()
  }
  return reply
    .header('Cache-Control', 'private, max-age=31536000')
    .header('ETag', etag)
    .type('image/webp')
    .header('Content-Length', fileStat.size)
    .send(fs.createReadStream(filePath, { fd, autoClose: true }))
}

/** 未命中缓存时进入交互队列生成（任务开始执行时客户端已断开则跳过生成） */
async function generateViaQueue(
  req: FastifyRequest,
  assetId: number,
  size: ThumbSize,
): Promise<string | null> {
  // 视口请求优先：若该资产的后台预热只是排在队列里还没开始，取消它，由本次交互任务接管；
  // 已开始执行的不抢占，ensureThumbnail 的 in-flight 去重会共享同一份结果。
  promoteQueuedThumbnail(assetId, size)
  return runInteractiveThumbnail<string | null>(() => {
    // F-02 轻量版：任务开始执行时客户端已断开 → 跳过生成，仅计数（快速滚动离屏请求）
    if (clientDisconnected(req)) {
      registerThumbnailCancelled()
      return Promise.resolve(null)
    }
    return ensureThumbnail(assetId, size)
  })
}

/**
 * 库作用域校验（前端在 URL 上带 `lib`，见 web/src/api/client.ts 的 setThumbLibrary）。
 *
 * 为什么需要：资产 id 是**库内自增**，`/api/thumb/:id` 只按 id 查当前库的 DB。
 * 切库瞬间在途的、以及详情页 `new Image()` 预加载发出的请求不带库语义，落库以后
 * 会命中新库的同 id 资产，返回一张毫不相干的照片，还要被浏览器按这个 URL 缓存一年。
 *
 * `lib` 缺省时**不校验**：前端在拿到第一份 /api/stats 之前并不知道库 id，那段窗口
 * 必须能正常出图（宁可退回旧的共享缓存，也不能让整面墙 404）。
 *
 * 抽成纯函数（当前库 id 由调用方传入）是为了能单测：判定逻辑不该被 meta.db 绑住。
 */
export function libMismatch(lib: string | undefined, currentLibraryId: number | null): boolean {
  if (lib === undefined) return false
  const id = Number(lib)
  return !Number.isInteger(id) || id !== currentLibraryId
}

export async function registerThumbRoutes(app: FastifyInstance): Promise<void> {
  const db = getDb()

  // 多库运行时（2026-12-17）：所有库都可现场生成缩略图——
  // 队列/管线/缓存路径全部按当前请求绑定的库作用域解析，不再有「只有挂载库能生成」的限制。

  app.get('/api/thumb/:id', async (req, reply) => {
    const { id } = req.params as { id: string }
    const query = req.query as { size?: string; lib?: string }
    const size = (query.size ?? 'grid') as ThumbSize
    if (!VALID_SIZES.has(size)) {
      return reply.code(400).send({ error: `size must be one of: ${[...VALID_SIZES].join(',')}` })
    }
    if (libMismatch(query.lib, getCurrentLibrary()?.id ?? null)) {
      return reply.code(404).send({ error: 'asset not in current library' })
    }

    const assetId = Number(id)
    if (!Number.isInteger(assetId) || assetId <= 0) return reply.code(400).send({ error: 'invalid id' })
    // 查的是**作用域库**的 DB（getDb 已按库池化）：同一句 SQL 在 A 的请求里查库 1、在 B 的里查库 2
    const row = db.prepare(`SELECT type, width, height FROM assets WHERE id = ?`).get(assetId) as
      { type: string; width: number | null; height: number | null } | undefined
    if (!row) return reply.code(404).send({ error: 'asset not found' })

    // 先看缓存是否可用：命中直接流式返回，不进入生成队列（P0-1）。
    // 命中 detail 时刷新 mtime，表示「这张最近被打开过」——只影响详情大图的淘汰判断。
    // 一小时内重复命中不重复写盘（同一张图会被照片墙预取与详情页连着请求）；
    // utimes 只改 mtime、不改 size，且发生在打开文件算 ETag 之前，与旧行为一致。
    const cachedPath = thumbCachePath(size, assetId)
    const cachedStat = usableStat(cachedPath)
    if (size === 'detail' && cachedStat) touchDetailCache(cachedPath)

    let outPath: string
    if (cachedStat) {
      outPath = cachedPath
    } else {
      // 懒生成（未命中才排队；任务开始执行时客户端已断开则跳过，仅计数）
      const generated = await generateViaQueue(req, assetId, size)
      if (!generated || !isCacheUsable(generated)) {
        // 断开与真失败区分：客户端已断开时静默结束，不算生成失败（不进失败清单）
        if (clientDisconnected(req)) return reply.raw.end()
        // 任务被取消/清理或资产已不在当前库，返回 404；否则是生成失败 500
        const stillExists = db.prepare(`SELECT 1 FROM assets WHERE id = ?`).get(assetId)
        if (!stillExists) return reply.code(404).send({ error: 'asset not found' })
        return reply.code(500).send({ error: 'thumbnail generation failed' })
      }
      outPath = generated
    }

    // 若该资产至今没有尺寸信息，用原文件尺寸回填（宽高比占位用）。
    // 修复（审查 P1-②）：必须读「原文件」而非缩略图——旧实现用 sharp 读
    // 刚生成的缩略图 metadata，把 320/1600/32 等缩略图尺寸写进了原图宽高，
    // 导致竖图被当横图、宽高比占位全错。ensureSize 内部已对 HEIC 用 ffprobe 兜底。
    // 修复（审查 B2）：条件改为非 video——实况照片（HEIC）同样可能读不出
    // 像素尺寸（如 IMG_0137 width/height 为 null），漏掉 live 则宽高永远为空，
    // 影响前端宽高比占位与原比例显示的预留扩展点。
    if (!row.width && !row.height && row.type !== 'video') {
      await ensureSize(assetId)
    }

    // 长缓存 + ETag 协商（逻辑收口在 serveThumbFile：private / 1 年 / mtime+size 弱校验）。
    // 缓存命中后文件可能刚好被清理任务删掉：此时 serveThumbFile 尚未写响应头，
    // 退回生成队列重试一次，避免把并发清理变成 500。
    const served = serveThumbFile(req, reply, outPath)
    if (served) return served
    const regenerated = await generateViaQueue(req, assetId, size)
    if (regenerated) {
      const retried = serveThumbFile(req, reply, regenerated)
      if (retried) return retried
    }
    if (clientDisconnected(req)) return reply.raw.end()
    const stillExists = db.prepare(`SELECT 1 FROM assets WHERE id = ?`).get(assetId)
    if (!stillExists) return reply.code(404).send({ error: 'asset not found' })
    return reply.code(500).send({ error: 'thumbnail generation failed' })
  })

  // 视频封面帧 = 视频缩略图（生成路径里对 video 自动走 ffmpeg 抽帧）
  // size 参数（修复：详情页播放前封面小——poster 默认 grid 档 320px，在详情舞台
  // 只有 180x320 一小块；传 size=detail 抽 1600px 帧，播放前显示清晰大封面）
  app.get('/api/video/:id/poster', async (req, reply) => {
    const { id } = req.params as { id: string }
    const query = req.query as { size?: string; lib?: string }
    const size = (query.size ?? 'grid') as ThumbSize
    if (!VALID_SIZES.has(size)) {
      return reply.code(400).send({ error: `size must be one of: ${[...VALID_SIZES].join(',')}` })
    }
    if (libMismatch(query.lib, getCurrentLibrary()?.id ?? null)) {
      return reply.code(404).send({ error: 'asset not in current library' })
    }
    const assetId = Number(id)
    if (!Number.isInteger(assetId) || assetId <= 0) return reply.code(400).send({ error: 'invalid id' })
    const row = db.prepare(`SELECT type FROM assets WHERE id = ?`).get(assetId) as
      { type: string } | undefined
    if (!row) return reply.code(404).send({ error: 'asset not found' })

    const cachedPath = thumbCachePath(size, assetId)
    const cachedStat = usableStat(cachedPath)
    let outPath: string
    if (cachedStat) {
      outPath = cachedPath
    } else {
      const generated = await generateViaQueue(req, assetId, size)
      if (!generated || !isCacheUsable(generated)) {
        // 断开与真失败区分：客户端已断开时静默结束，不算封面生成失败
        if (clientDisconnected(req)) return reply.raw.end()
        return reply.code(404).send({ error: 'poster not found' })
      }
      outPath = generated
    }

    // 长缓存 + ETag 协商（与缩略图同策略：封面内容修复后走 if-none-match 刷新）；
    // 命中文件若在打开前被清理，同样退回队列重生成一次。
    const served = serveThumbFile(req, reply, outPath)
    if (served) return served
    const regenerated = await generateViaQueue(req, assetId, size)
    if (regenerated) {
      const retried = serveThumbFile(req, reply, regenerated)
      if (retried) return retried
    }
    if (clientDisconnected(req)) return reply.raw.end()
    return reply.code(404).send({ error: 'poster not found' })
  })
}
