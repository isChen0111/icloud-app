/**
 * 缩略图流水线（懒生成）
 *
 * 对标 iCloud 的「衍生图分级」思想：
 * - grid  ：480px WebP，覆盖网格任意缩放级别
 * - detail：2560px WebP，详情页大图（与 2560 宽屏 1:1）
 * - poster：视频封面帧（ffmpeg 抽第 1 秒，再经 sharp 压成 grid 尺寸 WebP）
 *
 * 缓存路径：cache/thumbs/<size>/<assetId>.webp
 * 生成后把 assets 表对应 status 置为 done；网格预览图失败时持久化原因。
 *
 * 库归属（审查 C-02）：`getDb()` 返回的是「永不失效」的 Proxy，每次 `.prepare()` 都解析到
 * **当前**激活库。生成一张缩略图要几百毫秒到几十秒（视频抽帧更久），期间用户切库的话，
 * 结尾那几条 UPDATE 就会写到新库的同 id 资产上。所以 generate/ensureSize 都在开始时
 * 入口处快照当前库（`libraryPaths()`），写库前重新比对，不一致就整段放弃（一条 UPDATE 都不执行）。
 * 阶段 3-4：库身份改为**显式参数**往下传，不再各层各自去读全局。
 */
import fs from 'node:fs'
import path from 'node:path'
import sharp from 'sharp'
import type { Sharp } from 'sharp'
import { config } from '../config.js'
import { libraryPaths, type LibraryPaths } from '../core/libraryRuntime.js'
import { getDb } from '../db/index.js'
import { resolveInsideRoot } from '../utils/path.js'
import { ffprobeJson, runFfmpeg, runFfmpegToBuffer } from '../ffmpeg.js'
import { hdrFromFfprobeName, isHdrTransfer, probeMp4 } from '../metadata/mp4/index.js'
import { createLogger } from '../core/logger.js'
import { resourceProfile, PrioritySemaphore } from '../core/resources.js'

const log = createLogger('thumbs')

/**
 * 重型解码（HEIC/视频抽帧）全局信号量：受内存/CPU 预算约束，不能被其他类别借走；
 * 等待顺序交互优先于后台预热（同级 FIFO），不拒绝任务。
 */
const heavySlots = new PrioritySemaphore(resourceProfile.heavy.concurrency)

/** 供 /api/stats 展示重型解码当前运行/等待数 */
export function getHeavySlotMetrics(): { limit: number; running: number; waiting: number } {
  return { limit: heavySlots.limit, running: heavySlots.running, waiting: heavySlots.waiting }
}

/** 性能预设切换：动态调整重型解码安全阀上限（升额按优先级唤醒等待者，降额不抢占运行中任务） */
export function setHeavyConcurrency(limit: number): void {
  heavySlots.setLimit(limit)
}

// 单张图内部线程数由资源画像推导（libvips 线程 × 外层并发受 CPU 预算约束）
sharp.concurrency(resourceProfile.thumb.perJobThreads)

/** ffmpeg 解码/抽帧线程数：交互优先级更高，后台更省 CPU（供自适应降载） */
function ffmpegThreads(priority: 'interactive' | 'background'): string {
  return String(
    priority === 'background'
      ? resourceProfile.heavy.ffmpegThreadsBackground
      : resourceProfile.heavy.ffmpegThreadsInteractive,
  )
}

/** 缩略图档位 */
export type ThumbSize = keyof typeof config.thumbSizes

/** 删除进程异常退出后遗留的临时帧；只处理本流水线命名且已超过 24 小时的文件。 */
export function cleanStaleTempFiles(
  maxAgeMs = 24 * 60 * 60 * 1000,
  cacheDir: string = libraryPaths().cacheDir,
): void {
  const tempDir = path.join(cacheDir, 'tmp')
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(tempDir, { withFileTypes: true })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      log.warn(`[thumb] 无法读取临时目录 ${tempDir}:`, err)
    }
    return
  }

  const cutoff = Date.now() - maxAgeMs
  let removed = 0
  for (const entry of entries) {
    if (!entry.isFile() || !/^(?:frame|heic)_\d+_[a-z0-9]+\.png$/i.test(entry.name)) continue
    const tempPath = path.join(tempDir, entry.name)
    try {
      if (fs.statSync(tempPath).mtimeMs < cutoff) {
        fs.rmSync(tempPath)
        removed++
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        log.warn(`[thumb] 清理临时文件失败 ${tempPath}:`, err)
      }
    }
  }
  if (removed > 0) log.info(`[thumb] 已清理 ${removed} 个过期临时帧`)
}

/**
 * 缓存文件绝对路径，如 cache/thumbs/grid/123.webp
 *
 * `cacheDir` 默认取当前库。异步生成路径（generate / ensureSize）一律显式传快照值，
 * 否则生成中途切库会写到新库目录里；同步调用（删一行顺手删缓存）用默认值即可。
 */
export function thumbCachePath(
  size: ThumbSize,
  assetId: number,
  cacheDir: string = libraryPaths().cacheDir,
): string {
  return path.join(cacheDir, 'thumbs', size, `${assetId}.webp`)
}

/**
 * 缓存是否可用（R-17）。
 *
 * 只判 `existsSync` 不够：断电 / 强杀 / 磁盘满会留下 0 字节或截断的 .webp，
 * 而 `sharp(...).toFile()` 是直接写目标路径的非原子操作。
 * 这种坏文件一旦存在就被永久当有效 —— 前端 <img> 显示破图，点「重试」也命中缓存直接返回。
 * 因此要求 size > 0；stat 失败（并发删除等）同样视为不可用。
 */
export function isCacheUsable(filePath: string): boolean {
  try {
    return fs.statSync(filePath).size > 0
  } catch {
    return false
  }
}

/**
 * 原子写缩略图（R-17）：先写同目录临时文件再 rename 到目标路径。
 *
 * rename 在同一分区上是原子的 —— 中途断电只会留下 .tmp 垃圾（无人引用），
 * 不会出现「目标路径存在但内容不完整」的窗口。
 * Windows 上目标文件被其他进程占用时 rename 会 EPERM：删掉目标再试一次，
 * 仍失败则清理临时文件并抛出（调用方 catch 会删目标路径，见 generate 的兜底）。
 */
async function writeAtomicWebp(pipeline: Sharp, outPath: string): Promise<void> {
  const tmpPath = `${outPath}.${process.pid}-${Math.random().toString(36).slice(2, 10)}.tmp`
  await pipeline.toFile(tmpPath)
  try {
    fs.renameSync(tmpPath, outPath)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'EPERM' || code === 'EBUSY' || code === 'EEXIST') {
      fs.rmSync(outPath, { force: true })
      try {
        fs.renameSync(tmpPath, outPath)
        return
      } catch {
        /* 落到下方统一清理 */
      }
    }
    fs.rmSync(tmpPath, { force: true })
    throw err
  }
}

/**
 * 进行中的生成任务（in-flight 去重）：
 * 网格一次滚动会并发请求几十个缩略图，同一资产可能被多个请求/后台队列同时命中，
 * 并发写同一文件会损坏。用 Promise 缓存保证同一 (id, size) 全局只生成一次。
 *
 * R-07 修复（2026-10-28）：key 必须带库标识。资产 id 是每个库各自从 1 自增的，
 * lib1 的 id=42 和 lib6 的 id=42 是两张毫不相干的照片；切库后若沿用同一个 key，
 * 新库会复用旧库在途的 Promise → 回来的路径指向旧库缓存文件（照片墙上串图），
 * 旧任务 finally 里的 delete 还可能误删新库刚建立的那条。
 * 用库的 dbPath 做前缀最省事：切库时它必然变化，天然隔离。
 */
const inFlight = new Map<string, Promise<string | null>>()

/**
 * in-flight 去重键：库标识 + 资产 id + 档位。
 *
 * 抽出为独立函数是为了让单测能直接验证「不同库的同 id 不共键」（R-07），
 * 生产代码统一经 ensureThumbnail 使用，不直接调用。
 */
export function inFlightKey(
  assetId: number,
  size: ThumbSize,
  dbPath: string = libraryPaths().dbPath,
): string {
  return `${dbPath}|${assetId}:${size}`
}

/**
 * 资产修订号（ADR-0014 首期复用已有签名列，不新增数据库列）。
 * 队列加载待办时记录当时签名；真正执行前与库中当前签名比对，不一致即为旧修订任务，直接跳过。
 */
export function assetRevision(size: number | null | undefined, mtime: number | null | undefined): string {
  return `${size ?? ''}:${mtime ?? ''}`
}

/** 读取库中某资产当前修订号；资产不存在/已删返回 null */
function currentAssetRevision(
  db: ReturnType<typeof getDb>,
  assetId: number,
  ownerDbPath: string,
): string | null {
  if (libraryPaths().dbPath !== ownerDbPath) return null
  const row = db.prepare(`SELECT file_size, file_mtime FROM assets WHERE id = ?`).get(assetId) as
    { file_size: number | null; file_mtime: number | null } | undefined
  return row ? assetRevision(row.file_size, row.file_mtime) : null
}

/**
 * 确保某资产具备指定档位的缩略图；已存在则直接返回路径。
 * 这是「懒生成」的核心入口：API 请求缩略图 → 未命中 → 现场生成。
 *
 * 修复（F-07 系列）：grid 档且用户已忽略（thumb_status='error' + thumb_ignored=1）
 * 的任务不再自动重试——用户已明确放弃该图，重复尝试只会白耗 ffmpeg 并反复失败。
 * 手动「重试」会先把状态置 pending + ignored=0，走正常流程绕过此判断；detail 档不受影响。
 *
 * @param expectedRev 队列加载待办时记录的修订号（file_size:file_mtime）。
 *                    传入时若与库中当前签名不一致，说明是旧修订遗留任务，直接跳过不生成。
 */
export function ensureThumbnail(
  assetId: number,
  size: ThumbSize,
  priority: 'interactive' | 'background' = 'interactive',
  expectedRev?: string,
): Promise<string | null> {
  /** 本次请求所属的库：下面所有路径与归属判断都以这一份为准 */
  const lib = libraryPaths()
  const outPath = thumbCachePath(size, assetId, lib.cacheDir)
  // R-17：size > 0 才算命中，0 字节/截断的坏缓存视为未生成（否则永久破图且重试无效）
  if (isCacheUsable(outPath)) return Promise.resolve(outPath)
  if (size === 'grid' && isThumbIgnored(assetId)) return Promise.resolve(null)

  // 库标识 + 资产 id + 档位（见上方 inFlight 注释：跨库绝不能共用同一个 key）
  const key = inFlightKey(assetId, size, lib.dbPath)
  const pending = inFlight.get(key)
  if (pending) return pending // 已在生成 → 复用同一个 Promise

  const task = generate(assetId, size, priority, lib, expectedRev).finally(() => inFlight.delete(key))
  inFlight.set(key, task)
  return task
}

/** 该资产的网格缩略图是否已被用户忽略（仅 error 状态下的忽略标记生效） */
function isThumbIgnored(assetId: number): boolean {
  const row = getDb()
    .prepare(`SELECT thumb_ignored FROM assets WHERE id = ? AND thumb_status = 'error'`)
    .get(assetId) as { thumb_ignored: number } | undefined
  return row?.thumb_ignored === 1
}

/**
 * #7-A：生成缩略图时顺手把原图「显示方向」尺寸写回 assets（仅当库内值为空）。
 *
 * 为什么放 generate 而不是 routes/thumb.ts 的 ensureSize：后台预热队列不经过 HTTP 路由，
 * 只有挂在这条共用的生成路径上，清缓存重扫时才能把存量空值一并补齐。
 *
 * 尽力而为：读元数据 / 写库失败都吞掉，绝不影响缩略图生成。
 * orientation >= 5 表示 EXIF 90°/270° 旋转，宽高需互换才是用户看到的显示方向。
 */
function persistOriginalSize(
  db: ReturnType<typeof getDb>,
  assetId: number,
  ownerDbPath: string,
  meta: { width?: number; height?: number; orientation?: number },
): void {
  if (libraryPaths().dbPath !== ownerDbPath) return // 切库放弃（与 generate 的归属保护一致）
  if (!meta.width || !meta.height) return
  const swap = (meta.orientation ?? 1) >= 5
  try {
    db.prepare(`UPDATE assets SET width=?, height=? WHERE id=? AND (width IS NULL OR height IS NULL)`).run(
      swap ? meta.height : meta.width,
      swap ? meta.width : meta.height,
      assetId,
    )
  } catch (err) {
    log.warn(`[thumb] 写回尺寸失败 asset=${assetId}`, err instanceof Error ? err.message : err)
  }
}

/** 实际生成逻辑（被 ensureThumbnail 去重包装） */
async function generate(
  assetId: number,
  size: ThumbSize,
  priority: 'interactive' | 'background',
  lib: LibraryPaths,
  expectedRev?: string,
): Promise<string | null> {
  const outPath = thumbCachePath(size, assetId, lib.cacheDir)
  const db = getDb()
  /** 本次任务开始时所属的库（写库前必须仍等于当前库，见文件头「库归属」） */
  const ownerDbPath = lib.dbPath
  const row = db
    .prepare(
      `SELECT file_path, type, width, height, duration, file_size, file_mtime
       FROM assets WHERE id = ?`,
    )
    .get(assetId) as
    | {
        file_path: string
        type: string
        width: number | null
        height: number | null
        duration: number | null
        file_size: number | null
        file_mtime: number | null
      }
    | undefined
  if (!row) return null
  const startRev = assetRevision(row.file_size, row.file_mtime)
  if (expectedRev !== undefined && expectedRev !== startRev) {
    log.info(`[thumb] 旧修订任务跳过 asset=${assetId}（入队 ${expectedRev}，当前 ${startRev}）`)
    return null
  }

  const abs = resolveInsideRoot(lib.root, row.file_path)
  if (!abs) return null

  /** 写缓存/写库前复核：库未切走、资产行仍在、签名仍是本次生成开始时的版本 */
  const revisionStillCurrent = (): boolean => {
    if (currentAssetRevision(db, assetId, ownerDbPath) !== startRev) return false
    if (row.file_size == null || row.file_mtime == null) return true
    try {
      const st = fs.statSync(abs)
      return st.size === row.file_size && Math.trunc(st.mtimeMs) === row.file_mtime
    } catch {
      return false
    }
  }

  const target = config.thumbSizes[size]
  const quality = config.thumbQuality[size]

  try {
    if (!fs.existsSync(abs)) throw new Error('源文件不存在或无法访问')
    // 源文件已被覆盖/替换但还没等到下一轮扫描更新库：旧修订任务不再用新文件随意生成
    if (!revisionStillCurrent()) {
      log.info(`[thumb] 源文件或库中签名已变化，跳过旧修订任务 asset=${assetId}`)
      return null
    }
    fs.mkdirSync(path.dirname(outPath), { recursive: true })

    if (row.type === 'video') {
      // —— 视频：ffmpeg 抽帧 → sharp 缩放（帧走 PAM 无损管道，不落临时文件）——
      const releaseHeavy = await heavySlots.acquire(priority)
      let frame: FrameSource
      try {
        frame = await videoFrameSource(abs, target, row.duration, priority, lib.cacheDir)
      } finally {
        releaseHeavy()
      }
      try {
        await writeAtomicWebp(
          frame.image
            .resize(target, target, { fit: 'inside', withoutEnlargement: true })
            .keepIccProfile()
            .webp({ quality }),
          outPath,
        )
      } finally {
        // 兜底路径会产生临时帧，管道路径 release 是空操作
        frame.release()
      }
    } else if (isHeic(row.file_path)) {
      // —— HEIC：sharp 官方预编译无 HEVC 解码器 → 用 ffmpeg(libheif) 解码，PAM 无损管道直送 sharp ——
      const releaseHeavy = await heavySlots.acquire(priority)
      let frame: FrameSource
      try {
        frame = await heicFrameSource(abs, priority, lib.cacheDir)
      } finally {
        releaseHeavy()
      }
      try {
        // #7-A：HEIC 全尺寸解码帧顺手写回显示方向尺寸
        if ((row.width == null || row.height == null) && libraryPaths().dbPath === ownerDbPath) {
          try {
            persistOriginalSize(db, assetId, ownerDbPath, await frame.image.metadata())
          } catch {
            /* 元数据读取失败：吞掉，不阻断缩略图 */
          }
        }
        await writeAtomicWebp(
          frame.image.resize(target, target, { fit: 'inside', withoutEnlargement: true }).webp({ quality }),
          outPath,
        )
      } finally {
        frame.release()
      }
    } else {
      // —— 其他图片（JPG/PNG/…）：sharp 直接解码 ——
      // #7-A：写回原图显示方向尺寸（仅当原值为空；orientation>=5 时 W/H 互换）
      if ((row.width == null || row.height == null) && libraryPaths().dbPath === ownerDbPath) {
        try {
          persistOriginalSize(db, assetId, ownerDbPath, await sharp(abs, { failOn: 'none' }).metadata())
        } catch {
          /* 元数据读取失败：吞掉，不阻断缩略图 */
        }
      }
      await writeAtomicWebp(
        sharp(abs, { failOn: 'none' }) // failOn: 容忍 EXIF 损坏的半坏图
          .rotate() // 应用 EXIF 方向（rotate 是链式方法，不是构造选项）
          .resize(target, target, { fit: 'inside', withoutEnlargement: true })
          .keepIccProfile()
          .webp({ quality }),
        outPath,
      )
    }

    // 写缓存/写库前重新校验库归属与修订号：切库、资产被删或源文件被覆盖，
    // 都整段放弃，一条 UPDATE 都不执行；已落盘的旧缩略图立即清理，避免被后续请求误命中。
    if (!revisionStillCurrent()) {
      fs.rmSync(outPath, { force: true })
      log.warn(`[thumb] 生成期间库/资产/签名已变化，丢弃旧缩略图 asset=${assetId} size=${size}`)
      return null
    }
    // 更新状态（detail 生成成功时也顺带记录宽高兜底）
    if (size === 'grid') {
      // 先查旧状态（必须在 UPDATE 之前）：失败项重新生成成功 → 打自愈日志，解释失败清单里「项消失」的原因
      const prev = db
        .prepare(
          `SELECT thumb_status, thumb_error FROM assets WHERE id = ? AND (thumb_status = 'error' OR thumb_error IS NOT NULL)`,
        )
        .get(assetId) as { thumb_status: string; thumb_error: string | null } | undefined
      // 修复（F-07 系列）：失败保留 ignored——不无条件清 0，避免「忽略 → 被浏览重试失败 → 弹回失败」反复横跳
      db.prepare(`UPDATE assets SET thumb_status='done', thumb_error=NULL WHERE id=?`).run(assetId)
      if (prev) {
        log.info(
          `[thumb] 失败项已恢复 asset=${assetId}（重新生成成功，原错误: ${(prev.thumb_error ?? '').slice(0, 120)}）`,
        )
      }
    }
    if (size === 'detail') db.prepare(`UPDATE assets SET detail_status='done' WHERE id=?`).run(assetId)
    return outPath
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    log.error(`[thumb] 生成失败 asset=${assetId} size=${size}`, message)
    // 兜底（审查 #7 / R-17）：失败时清掉目标路径上的残留。
    // 写入已改原子（先 .tmp 再 rename），正常失败不会留下半成品；但这里仍要删——
    // 目标路径可能躺着上次遗留的坏文件（截断但长度非 0），留着会被 isCacheUsable 判为可用
    fs.rmSync(outPath, { force: true })
    // 只有资产仍属于本库且仍是本次开始时的修订，才把失败写回该行；
    // 否则旧修订任务会把刚覆盖的新资产错误标成 error。
    if (size === 'grid' && revisionStillCurrent()) {
      // grid 失败持久化 thumb_status='error' → 进失败清单（浮层可忽略/重试）。
      // 修复（F-07 系列）：不再覆盖 thumb_ignored——忽略状态由用户显式管理，失败不清除
      db.prepare(`UPDATE assets SET thumb_status='error', thumb_error=? WHERE id=?`).run(
        message.slice(0, 1000),
        assetId,
      )
    }
    // detail 档失败有意「不进失败清单」：失败清单只管理网格预览图（照片墙入口）。
    // detail_status 保持 pending，下次进详情页会重新懒生成；grid 已成功的资产不受影响。
    return null
  }
}

/**
 * 一次缩略图生成的「帧来源」。
 * 管道模式（PAM 裸像素 buffer）不落任何临时文件，release 是空操作；
 * 回落到 PNG 落盘兜底时才需要删文件。
 */
interface FrameSource {
  image: Sharp
  release: () => void
}

/**
 * 无损帧管道的 stdout 上限（80MB）。
 *
 * PAM 是「未压缩原始像素」，buffer 大小完全由像素数决定、解码前无法预知：
 * 12MP 手机照片 4032×3024×3 ≈ 36MB 可以接受，但全景图 14312×3628×3 ≈ 155MB，
 * 8 路并发同时解全景就是 1.2GB，会把进程撑爆。
 * 超过上限的帧主动失败、回落 PNG 落盘（慢但内存恒定），普通照片永远走不到这个分支。
 */
const PAM_MAX_BYTES = 80 * 1024 * 1024

/** 从 ffmpeg 的 PAM 输出里剥出裸像素与尺寸 */
interface PamFrame {
  data: Buffer
  width: number
  height: number
  /** PAM 的 DEPTH，即每像素通道数；sharp 的 raw 输入只接受 1~4 */
  channels: 1 | 2 | 3 | 4
}

/**
 * 解析 PAM（P7）头并切出像素区。
 *
 * 选 PAM 而不是 rawvideo，是因为 rawvideo **不带尺寸头**——sharp 的 raw 输入必须显式给出
 * width/height，否则没法构造图像。PAM 的头是纯文本，自带 WIDTH/HEIGHT/DEPTH，且负载仍是
 * 未压缩原始像素，等价于无损。
 *
 * 头长这样（MAXVAL 恒为 255，即 8bit/通道）：
 *   P7\nWIDTH 4032\nHEIGHT 3024\nDEPTH 3\nMAXVAL 255\nTUPLTYPE RGB\nENDHDR\n<像素…>
 *
 * MAXVAL 必须校验（2026-12-04）：10bit 源（iPhone HDR 视频）会让 ffmpeg 输出
 * MAXVAL 65535 的 16bit PAM，负载是 8bit 的两倍。此前不校验，按 width×height×depth
 * 截取只会拿到前半段字节，16bit 数据被当成 8bit 解释，产出彩色噪点封面却不报错。
 * 这里直接判失败，让调用方回落到 PNG 落盘路径（sharp 自己处理位深，结果正确）。
 */
export function parsePamHeader(buf: Buffer): PamFrame | null {
  // 头只有几百字节；先取前 1KB 找 ENDHDR，避免把 36MB 的负载转成字符串
  const probe = buf.subarray(0, Math.min(buf.length, 1024)).toString('latin1')
  if (!probe.startsWith('P7')) return null
  const end = /ENDHDR\r?\n/.exec(probe)
  if (!end) return null
  const headerEnd = end.index + end[0].length
  const header = probe.slice(0, end.index).replace(/\r/g, '')
  const width = Number(/^WIDTH (\d+)$/m.exec(header)?.[1])
  const height = Number(/^HEIGHT (\d+)$/m.exec(header)?.[1])
  const channels = Number(/^DEPTH (\d+)$/m.exec(header)?.[1])
  const maxval = Number(/^MAXVAL (\d+)$/m.exec(header)?.[1])
  if (!Number.isInteger(width) || !Number.isInteger(height) || !Number.isInteger(channels)) return null
  if (width <= 0 || height <= 0 || channels < 1 || channels > 4) return null
  if (maxval !== 255) return null
  const expected = width * height * channels
  const payload = buf.subarray(headerEnd)
  if (payload.length < expected) return null
  return { data: payload.subarray(0, expected), width, height, channels: channels as 1 | 2 | 3 | 4 }
}

/** 把 PAM 帧包装成 sharp 可用的只读图像（raw 输入，无再解码开销） */
function pamToSharp(frame: PamFrame): Sharp {
  const { width, height, channels } = frame
  return sharp(frame.data, { raw: { width, height, channels } })
}

/** 判断是否为 HEIC/HEIF（需要 ffmpeg 解码） */
function isHeic(relPath: string): boolean {
  const ext = path.extname(relPath).toLowerCase()
  return ext === '.heic' || ext === '.heif'
}

/** 用 ffmpeg(libheif) 把 HEIC 解码为全尺寸 PNG 临时文件（sharp 再二次处理） */
async function heicToPng(
  absPath: string,
  priority: 'interactive' | 'background',
  cacheDir: string,
): Promise<string> {
  const tmp = path.join(cacheDir, 'tmp', `heic_${Date.now()}_${Math.random().toString(36).slice(2)}.png`)
  fs.mkdirSync(path.dirname(tmp), { recursive: true })
  try {
    await runFfmpeg([
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-threads',
      ffmpegThreads(priority),
      '-i',
      absPath,
      '-frames:v',
      '1',
      tmp,
    ])
    return tmp
  } catch (error) {
    fs.rmSync(tmp, { force: true })
    throw error
  }
}

/**
 * HEIC → PAM buffer（无损管道，不落盘）。
 *
 * 为什么不写字：解码本身只要约 0.3s，旧实现那 3s 里 90% 花在把全尺寸帧编码成 PNG
 * 并写 10~12MB 临时文件、再由 sharp 读回来。走管道后单张 3.2s → 0.35s。
 *
 * 为什么不是 mjpeg：2026-11-05 实测，mjpeg 中间层（即使 `-q:v 2` 且 `yuvj444p`）会在细节
 * 密集的照片上引入可见损失——PSNR 仅 32~36dB，放大后叶丛发闷、边缘发虚。换成无损 PAM 后
 * PSNR 99dB，单张只慢 2%（651ms → 664ms），代价是 buffer 变大（见 PAM_MAX_BYTES）。
 *
 * 注意：这批 HEIC 内部是多路 HEVC 子图，ffmpeg 用 complex filtergraph 组装主图，
 * 所以**不能**加 `-vf`（会报 Simple and complex filtering cannot be used together），
 * 也**不能**加 `-map 0:v:0`（拿到的是 512×512 缩略图子图）。缩放一律交给 sharp。
 */
async function heicToPamBuffer(
  absPath: string,
  priority: 'interactive' | 'background',
): Promise<PamFrame | null> {
  try {
    const buf = await runFfmpegToBuffer(
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-threads',
        ffmpegThreads(priority),
        '-i',
        absPath,
        '-frames:v',
        '1',
        '-an',
        '-f',
        'image2pipe',
        '-c:v',
        'pam',
        '-',
      ],
      { maxBytes: PAM_MAX_BYTES },
    )
    if (buf.length === 0) throw new Error('ffmpeg 未输出任何帧数据')
    const frame = parsePamHeader(buf)
    if (!frame) throw new Error('PAM 头解析失败')
    return frame
  } catch (error) {
    // 管道失败（超 80MB 的大图 / 编码器不支持 / 文件损坏）→ 交给 PNG 落盘老路，
    // 保证「慢但能出图」，不让一张缩略图因为优化路径失败而进失败清单。
    log.warn(
      `[thumb] HEIC 无损管道失败，回落 PNG 落盘: ${path.basename(absPath)}（${(error as Error).message.slice(0, 120)}）`,
    )
    return null
  }
}

/** HEIC 帧来源：优先 PAM 无损管道，失败回落 PNG 临时文件 */
async function heicFrameSource(
  absPath: string,
  priority: 'interactive' | 'background',
  cacheDir: string,
): Promise<FrameSource> {
  const frame = await heicToPamBuffer(absPath, priority)
  if (frame) return { image: pamToSharp(frame), release: () => {} }
  const pngPath = await heicToPng(absPath, priority, cacheDir)
  return { image: sharp(pngPath, { failOn: 'none' }), release: () => fs.rmSync(pngPath, { force: true }) }
}

/** 用 ffmpeg 抽取视频某一帧为临时 PNG（供 sharp 二次处理；现已降级为兜底路径） */
async function extractVideoFrame(
  absPath: string,
  maxSize: number,
  duration: number | null,
  priority: 'interactive' | 'background',
  cacheDir: string,
): Promise<string> {
  const tmp = path.join(cacheDir, 'tmp', `frame_${Date.now()}_${Math.random().toString(36).slice(2)}.png`)
  fs.mkdirSync(path.dirname(tmp), { recursive: true })
  const colorChain = await posterColorChain(absPath)
  const vf = `scale='min(${maxSize},iw)':'min(${maxSize},ih)':force_original_aspect_ratio=decrease,${colorChain}`
  const seek =
    duration !== null && Number.isFinite(duration) && duration > 0
      ? Math.min(config.videoPosterSeek, duration / 2)
      : config.videoPosterSeek

  async function extractAt(seconds: number): Promise<void> {
    await runFfmpeg([
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-ss',
      String(seconds), // -ss 在 -i 前：快搜
      '-threads',
      ffmpegThreads(priority),
      '-i',
      absPath,
      '-vf',
      vf,
      '-frames:v',
      '1',
      tmp,
    ])
    if (!fs.existsSync(tmp) || fs.statSync(tmp).size === 0) {
      throw new Error(`No video frame available at ${seconds}s`)
    }
  }

  try {
    try {
      await extractAt(seek)
    } catch (error) {
      if (seek === 0) throw error
      fs.rmSync(tmp, { force: true })
      await extractAt(0)
    }
    return tmp
  } catch (error) {
    fs.rmSync(tmp, { force: true })
    throw error
  }
}

/** SDR：只把位深归一化到 8bit，颜色与原文件一致 */
const SDR_COLOR_CHAIN = 'format=rgb24'

/**
 * HDR → SDR：先线性化，用 hable 曲线压到 100nit 基准，再回到 bt709。
 * 少了这一段，HLG 的高光会整片糊白（逆光、灯光场景最明显）。
 */
const HDR_COLOR_CHAIN =
  'zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,' +
  'zscale=t=bt709:m=bt709:r=tv,format=rgb24'

/**
 * 视频封面的色彩链：HDR 源走色调映射，SDR 源只归一化位深。
 *
 * 为什么必须区分：把 HDR 链套到 SDR 视频上，整幅会明显压暗（实测平均差 41/255），
 * 库里几千条老视频全被改色不可接受。优先用 moov 的 colr（QuickTime 版 `nclc` 与
 * ISO 版 `nclx` 都认，由 probeMp4 顺手解析，2ms 级），不用每次 ffprobe —— 一次 spawn 300ms，
 * 摊在每张封面上太贵。
 * 例外：10-bit HEVC/AV1 但容器没写 colr 时 `colorUncertain=true`（色彩只写在码流 SPS VUI，
 * 纯 JS 不解析），此时再调一次 ffprobe 取 color_transfer，避免 HLG 视频被封成 SDR 偏色。
 * 其余读不到色彩信息一律按 SDR 处理：宁可画面平一点，也不主动改色。
 */
async function posterColorChain(absPath: string): Promise<string> {
  const probe = await probeMp4(absPath)
  if (probe?.colorUncertain) {
    try {
      const data = await ffprobeJson(absPath)
      const stream = data.streams?.find((s) => s.codec_type === 'video')
      const hdr = hdrFromFfprobeName(stream?.color_transfer)
      if (hdr != null) return hdr ? HDR_COLOR_CHAIN : SDR_COLOR_CHAIN
    } catch {
      // ffprobe 失败时沿用保守的 SDR 兜底
    }
  }
  return isHdrTransfer(probe?.colorTransfer ?? null) ? HDR_COLOR_CHAIN : SDR_COLOR_CHAIN
}

/**
 * 视频抽帧 → PAM buffer（无损管道）。
 * 与 HEIC 不同，视频可以放心用 `-vf scale`，所以缩放放在 ffmpeg 里做，
 * 送进 sharp 的已经是 maxSize 以内的帧（480×270×3 ≈ 380KB），内存完全不是问题。
 * 用 PAM 而非 rawvideo 同样是因为需要自带的尺寸头。
 *
 * 末尾的色彩链区分 HDR / SDR（2026-12-04 修复）：iPhone 17 默认录制 10bit HDR
 * （HEVC Main 10 / yuv420p10le / HLG），这种源 PAM 会输出 MAXVAL 65535（16bit/通道），
 * 而解析器按 8bit 取 width×height×3 字节，只拿到前一半 → 封面变成彩色噪点。
 * 所以必须显式 `format=rgb24` 把位深钉死在 8bit；HDR 源还要多走一段色调映射，
 * 否则高光被硬压成一团白，见 {@link posterColorChain}。
 */
async function extractVideoFramePam(
  absPath: string,
  maxSize: number,
  duration: number | null,
  priority: 'interactive' | 'background',
): Promise<PamFrame | null> {
  const colorChain = await posterColorChain(absPath)
  const vf = `scale='min(${maxSize},iw)':'min(${maxSize},ih)':force_original_aspect_ratio=decrease,${colorChain}`
  const seek =
    duration !== null && Number.isFinite(duration) && duration > 0
      ? Math.min(config.videoPosterSeek, duration / 2)
      : config.videoPosterSeek

  async function pipeAt(seconds: number): Promise<PamFrame> {
    const buf = await runFfmpegToBuffer([
      '-hide_banner',
      '-loglevel',
      'error',
      '-ss',
      String(seconds), // -ss 在 -i 前：快搜
      '-threads',
      ffmpegThreads(priority),
      '-i',
      absPath,
      '-vf',
      vf,
      '-frames:v',
      '1',
      '-an',
      '-f',
      'image2pipe',
      '-c:v',
      'pam',
      '-',
    ])
    if (buf.length === 0) throw new Error(`No video frame available at ${seconds}s`)
    const frame = parsePamHeader(buf)
    if (!frame) throw new Error(`PAM 头解析失败（${seconds}s）`)
    return frame
  }

  try {
    try {
      return await pipeAt(seek)
    } catch (error) {
      if (seek === 0) throw error
      return await pipeAt(0)
    }
  } catch (error) {
    log.warn(
      `[thumb] 视频抽帧无损管道失败，回落 PNG 落盘: ${path.basename(absPath)}（${(error as Error).message.slice(0, 120)}）`,
    )
    return null
  }
}

/** 视频帧来源：优先 PAM 无损管道，失败回落 PNG 临时文件 */
async function videoFrameSource(
  absPath: string,
  maxSize: number,
  duration: number | null,
  priority: 'interactive' | 'background',
  cacheDir: string,
): Promise<FrameSource> {
  const frame = await extractVideoFramePam(absPath, maxSize, duration, priority)
  if (frame) return { image: pamToSharp(frame), release: () => {} }
  const pngPath = await extractVideoFrame(absPath, maxSize, duration, priority, cacheDir)
  return { image: sharp(pngPath, { failOn: 'none' }), release: () => fs.rmSync(pngPath, { force: true }) }
}

/**
 * 获取媒体原图/原视频的像素尺寸（EXIF 缺失时的兜底，供前端计算宽高比占位）。
 * 结果写入 assets 表并返回。
 *
 * 修复（审查 P1-②）：此函数必须返回「原文件尺寸」。
 * 旧实现曾用缩略图 metadata 回填，导致 assets.width/height 被污染成
 * 320/1600/32 这类缩略图尺寸（竖图会被当横图）。这里只读原文件：
 *   - sharp 可解码（JPG/PNG/…）→ sharp.metadata()
 *   - HEIC/HEIF（sharp 官方无 HEVC 解码器）→ ffprobe 兜底读分辨率
 */
export async function ensureSize(assetId: number): Promise<{ width: number; height: number } | null> {
  const db = getDb()
  /** 任务开始时所属的库；await 之后写库前必须仍一致（审查 C-02，同 generate） */
  const lib = libraryPaths()
  const ownerDbPath = lib.dbPath
  const ownsLibrary = (): boolean => libraryPaths().dbPath === ownerDbPath
  const row = db.prepare(`SELECT file_path, width, height FROM assets WHERE id = ?`).get(assetId) as
    { file_path: string; width: number | null; height: number | null } | undefined
  if (!row) return null
  if (row.width && row.height) return { width: row.width, height: row.height }

  const abs = resolveInsideRoot(lib.root, row.file_path)
  if (!abs || !fs.existsSync(abs)) return null

  // ① sharp 直接读（支持 JPG/PNG/GIF/WebP 等）
  try {
    const meta = await sharp(abs, { failOn: 'none' }).metadata()
    if (meta.width && meta.height) {
      if (ownsLibrary()) {
        db.prepare(`UPDATE assets SET width=?, height=? WHERE id=?`).run(meta.width, meta.height, assetId)
      }
      return { width: meta.width, height: meta.height }
    }
  } catch {
    /* sharp 无法解码 → 走 ffprobe */
  }

  // ② ffprobe 兜底（HEIC/HEIF/罕见编码；BtbN lgpl-shared 版 ffprobe 可读）
  try {
    const size = await probeSize(abs)
    if (size) {
      if (ownsLibrary()) {
        db.prepare(`UPDATE assets SET width=?, height=? WHERE id=?`).run(size.width, size.height, assetId)
      }
      return size
    }
  } catch {
    /* 忽略 */
  }
  return null
}

/** 用 ffprobe 读取媒体像素尺寸（HEIC 等 sharp 不支持格式的兜底） */
async function probeSize(absPath: string): Promise<{ width: number; height: number } | null> {
  try {
    const data = await ffprobeJson(absPath)
    const stream = data.streams?.find((s) => s.codec_type === 'video' || s.codec_type === 'image')
    if (stream?.width && stream?.height) return { width: stream.width, height: stream.height }
    return null
  } catch {
    return null
  }
}
