/**
 * 统计与扫描路由
 *
 * GET /api/stats  ：库规模统计（照片/视频/实况数量、体积、缩略图队列积压）
 * POST /api/scan  ：触发一次全量扫描（幂等增量），扫描中重复调用返回进行中状态
 * GET  /api/dates ：按「年-月」分组：{ ym, label, count, offset } 倒序；
 *                   offset = 该月首资产在倒序流中的全局位置（日期快速定位跳转用）
 *
 * 性能修复（审查 P1-①）：
 *   旧实现首次 /api/stats 时用 fs.readdirSync/statSync 同步遍历整个照片库
 *   （2 万文件），会把 Node 事件循环阻塞 10~30 秒，期间所有缩略图/分页请求
 *   全部排队 —— 表现为"后端启动后首屏卡很久"。
 *   现改为：
 *     a) 体积缓存落盘到 cache/stats.json（进程重启不重算）；
 *     b) 未命中缓存时后台异步分片计算（每批让出事件循环），本次响应先返回
 *        totalBytes=null，算完写盘，后续请求读到真实值。
 *
 * 体积缓存第二轮修复（2026-11-02，逻辑已抽到 stats/sizeCache.ts）：
 *   上面 b) 只解决了"阻塞"，没解决"重复"——只要资产数或扫描轮次变化就重算，
 *   扫描期间资产数每 200 条提交就变一次，等于每 5 秒重走一遍整库。
 *   现在：任务运行期不遍历、缓存按库归属校验、过期期间返回旧值。
 */
import type { FastifyInstance } from 'fastify'
import fs from 'node:fs'
import path from 'node:path'
import { getDb } from '../db/index.js'
import { yieldToEventLoop } from '../core/async.js'
import { config } from '../config.js'
import { libraryPaths } from '../core/libraryRuntime.js'
import { runLibraryScan, scanProgress } from '../scanner/facade.js'
import { getThumbnailProgress, getQueueMetrics, queueSize, getAdaptiveSnapshot } from '../pipeline/queue.js'
import { getHeavySlotMetrics } from '../pipeline/thumbnails.js'
import { getCurrentLibrary } from '../context.js'
import { publicSyncState, syncState } from '../icloudpd/state.js'
import { importState, publicImportState, isImportBusy } from '../import/state.js'
import { getLibraryById, listLibraryIdsOf } from '../db/libraries.js'
import { currentUserOf } from '../http/session.js'
import { scopeOf } from '../http/library-scope.js'
import { createSizeCache } from '../stats/sizeCache.js'
import { getDataVersion } from '../db/dataVersion.js'
import { parseSourceParam, parseTypeParam } from '../utils/path.js'
import { createLogger } from '../core/logger.js'
import { activeJob, activeLibraryTaskOf, type JobInfo, type LibraryTaskSummary } from '../core/jobs.js'
import { publicResourceSnapshot, resourceProfile, taskSlots } from '../core/resources.js'
import { resourceScheduler } from '../core/resourceScheduler.js'

const log = createLogger('stats')

/** 实时调度快照：共享计算池 + 自适应采样 + 重型解码/长任务运行等待数 */
function schedulerSnapshot(): Record<string, unknown> {
  return {
    ...resourceScheduler.snapshot(),
    adaptive: getAdaptiveSnapshot(),
    heavy: getHeavySlotMetrics(),
    tasks: {
      limit: taskSlots.limit,
      running: taskSlots.running,
      waiting: taskSlots.waiting,
    },
  }
}

/** 体积缓存文件（落盘，避免每次启动重算）。取当前激活库 cacheDir（切库后自动跟随） */
function statsCachePath(): string {
  return path.join(libraryPaths().cacheDir, 'stats.json')
}

/**
 * 异步分片遍历一个目录树，累加所有文件字节数；每批让出事件循环，避免阻塞其他请求。
 * shouldAbort 用于「遍历期间切了库」时提前收尾 —— 结果会被 sizeCache 丢弃，
 * 不必为了一个注定作废的结果把整个旧库走完。
 */
async function walkSize(dir: string, batchSize = 256, shouldAbort?: () => boolean): Promise<number> {
  let total = 0
  const stack = [dir]
  let pending = 0 // 本批已 stat 的文件数，用于周期性让出事件循环
  while (stack.length > 0) {
    if (shouldAbort?.()) return total
    const cur = stack.pop()!
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true })
    } catch {
      continue // 目录被删除/无权限：跳过，不影响整体统计
    }
    for (const e of entries) {
      const full = path.join(cur, e.name)
      if (e.isDirectory()) {
        stack.push(full)
      } else if (e.isFile()) {
        try {
          total += fs.statSync(full).size
        } catch {
          /* 文件瞬时不可读：跳过 */
        }
        if (++pending >= batchSize) {
          pending = 0
          // 让出事件循环：让正在排队的缩略图/API 请求有机会执行
          await yieldToEventLoop()
        }
      }
    }
  }
  return total
}

/**
 * 统计缩略图失败项：「未忽略」与「已忽略」两个数。
 *
 * 合并成一条 GROUP BY（旧实现是两条独立 COUNT(*)，assets 表无 thumb_status 索引时
 * 等于每次请求两次全表扫描，见 schema.ts 的 idx_assets_thumb_status）。
 * thumb_ignored 为历史 NULL 的行按「未忽略」计，与旧 SQL 的 `= 0` 口径一致 ——
 * 这条边界容易写错，故导出本函数供单测直接验口径。
 */
export function countThumbFailures(db: ReturnType<typeof getDb>): {
  active: number
  ignored: number
} {
  const rows = db
    .prepare(
      `SELECT thumb_ignored AS ignored, COUNT(*) AS count
       FROM assets WHERE thumb_status = 'error' GROUP BY thumb_ignored`,
    )
    .all() as { ignored: number | null; count: number }[]
  let active = 0
  let ignored = 0
  for (const row of rows) {
    if (row.ignored === 1) ignored = row.count
    else active += row.count
  }
  return { active, ignored }
}

/**
 * 当前正在跑的长任务（顶栏「正在同步 · 库名」用；null = 空闲）。
 *
 * 判定口径已收进 `core/jobs.ts`（阶段 3-1）：`routes/libraries.ts` 的忙碌守卫用的是
 * 同一份优先级，两处不会再出现「顶栏说在同步、守卫说在扫描」这种自相矛盾。
 * 这里只负责把任务快照换成前端的响应形状。
 */
function currentTask(libraryId: number): JobInfo | null {
  const nameOf = (id: number | null): string | null =>
    id != null ? (getLibraryById(id)?.name ?? null) : null
  const task = activeJob({ nameOf })
  return task?.libraryId === libraryId ? task : null
}

/**
 * 当前用户名下各库的主导任务摘要（只包含忙库）。
 *
 * 照片库管理页要同时展示多个库：非当前库也要能显示「同步中 / 扫描中」，
 * 而当前库作用域的 `/api/stats.sync|import|scan` 字段在切库后不会描述别的库。
 * 这里只读内存状态并按 owner 过滤，不按库开 DB 连接，也不返回别人库的任务。
 */
function libraryTasksOfUser(userId: number): Record<number, LibraryTaskSummary> {
  const out: Record<number, LibraryTaskSummary> = {}
  for (const libId of listLibraryIdsOf(userId)) {
    const task = activeLibraryTaskOf(libId)
    if (task) out[libId] = task
  }
  return out
}

export async function registerStatsRoutes(app: FastifyInstance): Promise<void> {
  const db = getDb()

  /**
   * 「你名下还没有库」时的零值快照。
   *
   * 为什么必须在这里短路，而不是让下面的代码照常跑：本文件里所有 `db.` 都会经
   * `getDb()` 的 Proxy 解析到 `libraryPaths()`，而请求没有作用域时它退回到**挂载库**
   * （全局单例，可能是别人的库）。照常跑就会把别人库的照片数、体积、同步日志
   * （含 Apple ID）一起回给一个零库账号。
   *
   * 各字段逐条给中性的零值，而不是只把计数清零：`sync.log` / `import.failures`
   * 都是全局单例，同样可能描述着别人的库。
   */
  function emptyStats() {
    return {
      assets: 0,
      photos: 0,
      videos: 0,
      livePhotos: 0,
      dataVersion: 0,
      totalBytes: 0,
      totalSizeGB: 0,
      thumbQueue: 0,
      // 并发上限与库无关，照常给（前端调度器要用它；跟随性能预设实时变化）
      thumbConcurrency: resourceProfile.thumb.total,
      // 资源画像与自适应槽位快照：前端缩略图调度器用 resources.client.thumbConcurrency
      resources: publicResourceSnapshot(),
      scheduler: schedulerSnapshot(),
      thumbQueueMetrics: { running: 0, interactiveRunning: 0, interactiveWaiting: 0, cancelled: 0 },
      thumbnails: { status: 'idle' as const, total: 0, processed: 0, completed: 0, pending: 0, failed: 0 },
      ignoredThumbnails: 0,
      scan: {
        status: 'idle' as const,
        libraryId: 0,
        runId: 0,
        source: 'idle' as const,
        totalFiles: 0,
        scannedFiles: 0,
        assetsFound: 0,
        assetsAdded: 0,
        assetsChanged: false,
        livePairs: 0,
        message: '',
      },
      library: null,
      sync: {
        status: 'idle' as const,
        phase: 'idle' as const,
        watcherCollecting: false,
        libraryId: 0,
        kind: 'full' as const,
        message: '',
        downloaded: 0,
        startedAt: null,
        finishedAt: null,
        errorKind: null as null,
        retryAttempt: 0,
        retryMax: 0,
        retryAt: null as string | null,
        log: [] as string[],
      },
      import: {
        status: 'idle' as const,
        phase: 'idle' as const,
        libraryId: 0,
        source: 'local' as const,
        mode: 'copy' as const,
        message: '',
        totalFiles: 0,
        processedFiles: 0,
        skipped: 0,
        exifPatched: 0,
        exifSkipped: 0,
        exifFailed: 0,
        exifMtimeFailed: 0,
        failedCount: 0,
        failures: [],
        cancelRequested: false,
        watcherCollecting: false,
        startedAt: null,
        finishedAt: null,
      },
      task: null,
      libraryTasks: {} as Record<number, LibraryTaskSummary>,
    }
  }

  /**
   * 体积缓存（逻辑见 stats/sizeCache.ts）。
   *
   * 三条规则决定它什么时候真的去遍历磁盘：
   *   ① 扫描 / 导入 / 同步在跑时不遍历（否则扫描期间资产数每 200 条一变，
   *      等于每 5 秒把 2 万文件重走一遍）；
   *   ② contextKey 绑定库，切库即失效，落盘前再校验一次归属；
   *   ③ 单飞 + 脏标记，过期期间返回旧值而不是 null。
   *
   * 注意 isQuiet **不包含**缩略图生成：体积统计的是源文件字节数，跟缩略图无关，
   * 否则新库首次扫描后要等缩略图全生成完（可能数小时）体积才更新。
   */
  const sizeCache = createSizeCache({
    // 读两次会跨库拼串（中间切库时 dbPath 与 root 可能来自不同库），一次取完
    contextKey: () => {
      const lib = libraryPaths()
      return `${lib.dbPath}|${lib.root}`
    },
    libraryRoot: () => libraryPaths().root,
    cachePath: statsCachePath,
    countAssets: () => (db.prepare(`SELECT COUNT(*) AS c FROM assets`).get() as { c: number }).c,
    dataVersion: () => getDataVersion(db),
    isQuiet: () =>
      scanProgress.status !== 'scanning' &&
      // 用 isImportBusy 而不是比 status：取消后流水线仍在拷文件（cancelled 且未收尾），
      // 那段时间体积仍在变，不能当成安静期去遍历
      !isImportBusy() &&
      syncState.status !== 'running' &&
      syncState.status !== 'waiting_retry',
    walk: (dir, shouldAbort) => walkSize(dir, 256, shouldAbort),
    exists: (p) => fs.existsSync(p),
    readFile: (p) => fs.readFileSync(p, 'utf8'),
    writeFile: (p, data) => {
      fs.mkdirSync(path.dirname(p), { recursive: true })
      fs.writeFileSync(p, data)
    },
    now: Date.now,
    log: (message, err) => log.error(message, err),
  })

  // 不在路由注册时主动开算：registerStatsRoutes 早于启动扫描开始，此时 scanProgress
  // 仍是 idle，isQuiet 会误判成安静期，体积遍历会与启动扫描的 collect 同时抢磁盘 IO。
  // 交给首次 /api/stats 请求按当前 isQuiet 决策（扫描期间跳过，扫描结束后再补算）。

  app.get('/api/stats', async (request, reply) => {
    // 没有任何库（还没建库，或这个账号名下没有库）→ 回零值，**不碰任何库**。
    // 理由见 emptyStats()：没有作用域时 db 会退回到挂载库，那是别人的。
    const scope = scopeOf(request)
    if (!scope) return reply.send(emptyStats())
    const libraryId = scope.library.id
    const empty = emptyStats()

    // 展示口径排除已确认的重复项（3.5-15）：否则照片墙上少一张、顶栏却仍按两道算
    const byType = db
      .prepare(`SELECT type, COUNT(*) AS count FROM assets WHERE dup_of IS NULL GROUP BY type`)
      .all() as { type: string; count: number }[]

    const counts: Record<string, number> = { photo: 0, video: 0, live: 0 }
    for (const r of byType) counts[r.type] = r.count

    const total = counts.photo + counts.video + counts.live
    // 体积缓存的 key 用**全表行数**：重复项文件仍在磁盘上，占的还是这块盘，
    // 从 key 里去掉会让「标记一条重复」触发一次无意义的重算，且口径与 totalBytes 不一致
    const totalRows = (db.prepare(`SELECT COUNT(*) AS c FROM assets`).get() as { c: number }).c

    // 资产数据版本：只在真实变更时递增、跨重启保持；前端/下游缓存用它判断是否刷新
    const dataVersion = getDataVersion(db)
    // 资产数 / 数据版本变化只标记过期；真正重算要等没有任务在跑
    sizeCache.touch(totalRows)
    sizeCache.ensure()
    const bytes = sizeCache.bytes

    const thumbnailProgress = getThumbnailProgress()
    const { active: activeThumbnailFailures, ignored: ignoredThumbnailFailures } = countThumbFailures(db)
    const adjustedThumbnailProgress = {
      ...thumbnailProgress,
      failed: activeThumbnailFailures,
    }

    return reply.send({
      assets: total,
      photos: counts.photo,
      videos: counts.video,
      livePhotos: counts.live,
      dataVersion,
      totalBytes: bytes, // null = 后台计算中（前端尚未消费该字段，可安全为 null）
      totalSizeGB: bytes === null ? null : Number((bytes / 1024 ** 3).toFixed(1)),
      thumbQueue: queueSize(),
      // 前端缩略图调度器的并发上限以 resources.client.thumbConcurrency 为准（min(后端交互预算, 浏览器同源连接上限)）；
      // 保留 thumbConcurrency 字段兼容旧前端 = 当前性能预设下的总槽位上限
      thumbConcurrency: resourceProfile.thumb.total,
      resources: publicResourceSnapshot(),
      // 实时调度器快照（弹性共享池 / 自适应采样 / 重型解码与长任务运行等待数）
      scheduler: schedulerSnapshot(),
      // F-02 诊断指标：运行中 / 交互运行中 / 交互等待 / 已跳过（客户端断开被拦下的请求）
      thumbQueueMetrics: getQueueMetrics(),
      thumbnails: adjustedThumbnailProgress,
      // 已忽略失败项计数（F-07 系列）：浮层入口三态展示用
      ignoredThumbnails: ignoredThumbnailFailures,
      scan: scanProgress.libraryId === libraryId ? { ...scanProgress } : empty.scan,
      // P0 新增：当前激活库与 icloudpd 同步任务状态（前端 status 组件轮询展示）
      library: (() => {
        const lib = getCurrentLibrary()
        if (!lib) return null
        /**
         * 只回「这个库是你的」时才算「当前库」（S3）。
         *
         * `getCurrentLibrary()` 在 managed 场景下仍会拿到**别人的**那一行（作用域里登记了
         * 库行，上下文没切）——那时把 name/account/authStatus 回给超管，等于把别人的
         * Apple ID 邮箱和认证状态送到前端顶栏。那不是聚合数，是库的私有属性，
         * managed 的权限止于「库名 + 数量 + 体积」（见 /api/users/:id/libraries）。
         */
        const me = currentUserOf(request)
        if (!me || lib.owner_user_id !== me.id) return null
        return {
          id: lib.id,
          name: lib.name,
          account: lib.account,
          authStatus: lib.auth_status,
          lastSyncAt: lib.last_sync_at,
        }
      })(),
      sync:
        syncState.libraryId === libraryId
          ? {
              ...publicSyncState(syncState),
              // 日志截断返回最近 200 行（stats 5s 轮询，控制响应体积）
              log: syncState.log.slice(-200),
            }
          : empty.sync,
      // 导入本地目录任务状态（前端 ImportDialog 轮询展示进度/失败清单）
      import: importState.libraryId === libraryId ? publicImportState() : empty.import,
      // 当前长任务（顶栏「正在同步 · 库名」用；null = 空闲）
      task: currentTask(libraryId),
      // 当前用户名下每个忙库的主导任务摘要（照片库卡片用；非当前库也能看到状态）
      libraryTasks: (() => {
        const me = currentUserOf(request)
        return me ? libraryTasksOfUser(me.id) : {}
      })(),
    })
  })

  app.post('/api/scan', async (_req, reply) => {
    if (scanProgress.status === 'scanning') {
      return reply.code(409).send({ error: 'scan already running', scan: scanProgress })
    }
    // 导入期间 watcher 是停着的，手动扫描成了唯一入口；但此刻文件正在被归置，
    // 扫出来的结果下一秒就过期，还会在导入结束后的统一扫描之外多拍一份快照（C-05）。
    if (isImportBusy()) {
      return reply.code(409).send({ error: '正在导入照片，请等待完成或取消后再扫描', scan: scanProgress })
    }
    // 不阻塞请求：后台执行扫描，前端轮询 /api/stats 看进度。
    // 手动重新扫描是兜底入口：忽略清单签名复用，强制全量重探（用于同名同 mtime 覆盖等异常）。
    void runLibraryScan(libraryPaths(), 'manual', { forceReprobe: true }).catch((err) => {
      scanProgress.status = 'error'
      scanProgress.message = (err as Error).message
      log.error('[scan] failed:', err)
    })
    return reply.send({ started: true, scan: scanProgress })
  })

  app.get('/api/dates', async (req, reply) => {
    const q = req.query as { source?: string; type?: string }
    const { source, error: sourceError } = parseSourceParam(q.source)
    if (sourceError) return reply.code(400).send({ error: sourceError })
    const { type, error: typeError } = parseTypeParam(q.type)
    if (typeError) return reply.code(400).send({ error: typeError })
    // 月份骨架与照片墙必须是同一个来源 + 类型口径：骨架决定滚动条长度与 offset
    // 跳页位置，两边不一致会让「点月份跳到一半空白」，或者月份计数比照片墙多。
    const filterConds: string[] = []
    const filterArgs: string[] = []
    if (source) {
      filterConds.push('source = ?')
      filterArgs.push(source)
    }
    if (type) {
      filterConds.push('type = ?')
      filterArgs.push(type)
    }
    // 月份分组与偏移必须与 /api/assets 同口径，否则「点月份跳过去」会落在错误的位置
    filterConds.push('dup_of IS NULL')
    const filterWhere = filterConds.length ? `WHERE ${filterConds.join(' AND ')}` : ''
    const groups = db
      .prepare(
        `SELECT ym, COUNT(*) AS cnt,
                MAX(CASE WHEN rn = 1 THEN id END) AS thumb_id,
                MAX(CASE WHEN rn = 1 THEN file_mtime END) AS thumb_rev
         FROM (
           SELECT substr(taken_at_local, 1, 7) AS ym, id, file_mtime,
                  ROW_NUMBER() OVER (
                    PARTITION BY substr(taken_at_local, 1, 7)
                    ORDER BY taken_at_utc DESC, id DESC
                  ) AS rn
           FROM assets
           ${filterWhere}
         )
         GROUP BY ym ORDER BY ym DESC`,
      )
      .all(...filterArgs) as {
      ym: string
      cnt: number
      thumb_id: number | null
      thumb_rev: number | null
    }[]

    // 累加出每月全局偏移（倒序：最新月 offset=0，其后顺延）→ 前端点月份即可 offset 跳页
    let acc = 0
    const items = groups.map((g) => {
      const item = {
        ym: g.ym,
        label: `${Number(g.ym.slice(0, 4))}年${Number(g.ym.slice(5))}月`,
        count: g.cnt,
        offset: acc,
        thumbId: g.thumb_id, // 该月代表缩略图（可能为 null，理论上每月都有资产故非空）
        thumbRev: g.thumb_rev ?? 0, // 代表缩略图的缓存版本（覆盖后联动前端 URL，避免月份小图被浏览器旧缓存锁死）
      }
      acc += g.cnt
      return item
    })
    return reply.send({ unit: 'month', items })
  })
}
