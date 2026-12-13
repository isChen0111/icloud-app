/**
 * 照片库路由（P0 单活跃库模型）
 *
 * GET   /api/libraries            ：库列表（account 打码，不泄露完整邮箱）
 * POST  /api/libraries {name}     ：新建库并激活（首次引导「设置库名」步骤）
 * PATCH /api/libraries/:id/active ：切换激活库（热切换：停 watcher → 清队列 → 关 DB
 *                                   → 覆写 config → 重开 DB → 重扫 → 启 watcher）
 *
 * 热切换保证（对应架构文档 §3.2.2）：
 *   1. 同步任务在跑/在等重试时拒绝切换（409），避免 icloudpd 进程写错库目录；
 *   2. 缩略图队列清空 + 进度复位，旧库任务不会串到新库；
 *   3. 现有路由持有 getDb() 代理，切库后自动指向新库连接，零改动。
 */
import type { FastifyInstance } from 'fastify'
import { positiveIdParams, z, type ZodTypeProvider } from '../core/validation.js'
import { sendError } from '../core/errors.js'
import { createLogger } from '../core/logger.js'

const log = createLogger('libraries')
import {
  listLibraries,
  getLibraryById,
  createLibrary,
  setActiveLibrary,
  deleteLibrary,
  updateLibraryConfig,
  validateLibraryName,
  type LibraryRow,
} from '../db/libraries.js'
import { applyLibraryPaths, getCurrentLibrary, resetLibraryPaths } from '../context.js'
import { closeDb, getDb } from '../db/index.js'
import { stopWatcher, startWatcher } from '../scanner/watcher.js'
import { runScan, scanProgress } from '../scanner/index.js'
import { clearThumbnailQueue } from '../pipeline/queue.js'
import { isSyncBusy } from '../icloudpd/sync.js'
import { resetSyncState, syncState } from '../icloudpd/state.js'
import { isImportBusy, importState } from '../import/state.js'
import { stopAuth } from '../icloudpd/auth.js'
import { isCloudDiffBusy, resetCloudDiffState } from '../clouddiff/state.js'
import { isMigrateBusy, resetMigrateState } from '../migrate/state.js'
import { clearPrecheck } from '../migrate/index.js'
import { clearActiveReport } from '../clouddiff/store.js'
import fs from 'node:fs'
import { promises as fsp } from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'

/** 单个来源（iCloud 下载 / 本地导入）的照片与视频数 */
export interface SourceCounts {
  photos: number
  videos: number
}

/** 一个库的计数快照：总量 + 按来源拆分（三行数字必须来自同一次查询） */
export interface LibraryCounts extends SourceCounts {
  icloud: SourceCounts
  imported: SourceCounts
}

function emptyCounts(): LibraryCounts {
  return {
    photos: 0,
    videos: 0,
    icloud: { photos: 0, videos: 0 },
    imported: { photos: 0, videos: 0 },
  }
}

/**
 * 只读统计某库 library.db 的照片/视频数（无 DB / 打不开 → 全 0，不影响列表）。
 *
 * 2026-12-05 起多给一份「按来源拆分」：设置页每张库卡片要同时显示
 * 总量、iCloud、导入目录三行，而总量不能靠两个来源相加来拼——照 /api/stats 的口径
 * 照片含实况（live）、视频不含实况附带视频，两边各自累加很容易算漏。
 * 这里一次 GROUP BY (src, type) 出全部数字，同一快照内天然自洽。
 *
 * 来源表达式：优先用 source 列；旧库（本版本之前建、且从未被激活过所以没走过启动补列）
 * 退回按 file_path 首段派生，口径与 db/libraryMigrations.ts 的 v2 回填完全一致，切过去之后数字不会跳变。
 * 两者都没有只会出现在测试的极简表里，此时全部计入 iCloud。
 */
function countAssets(dbPath: string): LibraryCounts {
  const zero = emptyCounts()
  try {
    if (!fs.existsSync(dbPath)) return zero
    const db = new Database(dbPath, { readonly: true })
    try {
      const columns = new Set(
        (db.prepare(`PRAGMA table_info(assets)`).all() as { name: string }[]).map((c) => c.name),
      )
      const srcExpr = columns.has('source')
        ? `COALESCE(source, 'icloud')`
        : columns.has('file_path')
          ? `CASE WHEN substr(lower(file_path), 1, 7) IN ('import\\', 'import/') THEN 'import' ELSE 'icloud' END`
          : `'icloud'`
      const rows = db
        .prepare(`SELECT ${srcExpr} AS src, type, COUNT(*) AS c FROM assets GROUP BY src, type`)
        .all() as { src: string; type: string; c: number }[]

      const out = emptyCounts()
      for (const r of rows) {
        const bucket = r.src === 'import' ? out.imported : out.icloud
        // 与主页 /api/stats 口径统一：照片数 = 普通照片 + 实况照片（live），视频数不含实况附带视频
        if (r.type === 'photo' || r.type === 'live') {
          bucket.photos += r.c
          out.photos += r.c
        } else if (r.type === 'video') {
          bucket.videos += r.c
          out.videos += r.c
        }
      }
      return out
    } finally {
      db.close()
    }
  } catch {
    return zero
  }
}

/**
 * 库计数缓存（10 秒 TTL）
 *
 * 背景：GET /api/libraries 对**每个库**都 `new Database(dbPath)` 开一次只读连接、
 * 跑一次 GROUP BY、再 close。设置中心打开期间每 5 秒拉一次列表，3 个库就是
 * 每 5 秒 3 次连接开闭 + 3 次索引扫描（含非激活库，产生无谓的 WAL 读锁与句柄抖动）。
 * 而库计数只在「扫描落库 / 删照片」时变化，属低频数据，没必要每轮都真算。
 *
 * 失效策略：key 带 token（扫描轮次 + 扫描状态 + 导入状态）。状态位一变 key 就变，
 * 扫描结束立刻重算，不用等 TTL 过期 —— 这是 TTL 之外的必要补充，因为扫描期间
 * runId 早已自增、结束时不带新信号，只看 runId 会让「扫描完成」滞后 10 秒。
 */
const COUNT_CACHE_TTL_MS = 10_000
/** 缓存条目上限：切库/删库 + 状态位组合会累积，超限整体丢弃（比 LRU 简单且够用） */
const COUNT_CACHE_MAX = 32
interface CountCacheEntry {
  counts: LibraryCounts
  at: number
}
const countCache = new Map<string, CountCacheEntry>()

/** 测试隔离：模块级缓存必须在用例之间清空，否则前一个用例的数字会串到后一个 */
export function resetCountCache(): void {
  countCache.clear()
}

/** 构造缓存 token：把「会影响资产数」的离散状态位拼进来，任一变化即视为新 key */
export function countCacheToken(): string {
  return `${scanProgress.runId}:${scanProgress.status}:${importState.status}`
}

/** 带缓存的库计数（导出供测试直接驱动，路由内部使用） */
export function countAssetsCached(dbPath: string, token: string): LibraryCounts {
  const key = `${dbPath}#${token}`
  const now = Date.now()
  const hit = countCache.get(key)
  if (hit && now - hit.at < COUNT_CACHE_TTL_MS) {
    return hit.counts
  }
  const fresh = countAssets(dbPath)
  if (countCache.size >= COUNT_CACHE_MAX) countCache.clear()
  countCache.set(key, { counts: fresh, at: now })
  return fresh
}

/** 库列表的对外形态（激活标记 + 目录展示；本地单机应用，账号原样返回供完整显示） */
function toPublic(row: LibraryRow) {
  return {
    id: row.id,
    name: row.name,
    account: row.account,
    authStatus: row.auth_status,
    lastSyncAt: row.last_sync_at,
    createdAt: row.created_at,
    active: row.active === 1,
    libraryRoot: row.library_root,
    cacheDir: row.cache_dir,
    cookieDir: row.cookie_dir,
    untilFound: row.until_found,
    recentLimit: row.recent_limit,
    detailCacheDays: row.detail_cache_days,
  }
}

/**
 * 切库 / 删库 / 删照片 守卫：同步任务执行中或照片库扫描进行中 → 返回错误文案（null = 放行）。
 * 抽出为独立函数便于单元测试（审查 P1 在途扫描守卫 + 同步任务守卫）。
 *
 * 'delete-asset' 用于 DELETE /api/assets（R-15/R-16）：扫描在途时删除会与删除对账互相踩
 * （对账基于本轮遍历快照，刚删掉的文件可能被重新插入或被判孤儿），同步在途时 icloudpd
 * 正在写同一目录，所以同样拒绝。
 */
/**
 * 库名解析器：`null` 表示「当前激活库」。
 *
 * 为什么让路由注入而不是守卫自己查库：守卫要保持纯函数（单测不碰 DB、不依赖真实 cache），
 * 一旦它自己去读 meta.db，测试就会读到你本机的库名，文案断言立刻碎掉。
 */
export type LibraryNameOf = (id: number | null) => string | null

/** 生产环境用的解析器：按 id 查库名，id 为 null 取当前激活库 */
export function busyLibraryName(id: number | null): string | null {
  const lib = id != null ? getLibraryById(id) : getCurrentLibrary()
  return lib?.name ?? null
}

/** 文案前缀：有库名就带上，没有就退回旧文案（测试与无库场景） */
function tag(name: string | null): string {
  return name ? `照片库「${name}」` : ''
}

/**
 * 忙碌守卫（15 个分支的矩阵，见 §5.1）。文案带库名：多库之后「正在同步」不说是哪个库，
 * 用户看到 409 不知道该等哪一边，也不知道该去哪个库取消。
 */
export function libraryBusyGuard(
  action: 'switch' | 'delete' | 'delete-asset',
  opts?: { libraryName?: LibraryNameOf },
): string | null {
  const nameOf = (id: number | null): string | null => opts?.libraryName?.(id) ?? null

  // 导入任务在跑时拒绝切库/删库/删照片（导入会向 import/ 目录写文件并依赖 runScan 落库）
  if (isImportBusy()) {
    // 三个阶段文案不同（C-06）：归置中可取消、取消后正在收尾、落库中不可取消。
    // 一律说「请等待完成或取消」会在后两种情况下误导用户去点一个已经无效的取消。
    const what =
      importState.phase === 'scanning'
        ? '导入的照片正在入库，请稍候'
        : importState.cancelRequested
          ? '导入正在收尾，请稍候'
          : '正在导入照片，请等待完成或取消'
    const prefix = tag(nameOf(null))
    if (action === 'switch') return `${prefix}${what}再切换照片库`
    if (action === 'delete-asset') return `${prefix}${what}再删除照片`
    return `${prefix}${what}再删除照片库`
  }
  if (isSyncBusy()) {
    const prefix = tag(nameOf(syncState.libraryId))
    if (action === 'switch') return `${prefix}同步任务执行中，请先等待完成或取消后再切换照片库`
    if (action === 'delete-asset') return `${prefix}同步任务执行中，请先等待完成或取消后再删除照片`
    return `${prefix}同步任务执行中，请先等待完成或取消后再删除照片库`
  }
  // 云端对齐检查会跑 icloudpd（共用 cookie 目录）并增删本地文件，切库/删库/删照片都必须等它结束
  if (isCloudDiffBusy()) {
    const prefix = tag(nameOf(null))
    if (action === 'switch') return `${prefix}云端对齐检查执行中，请先等待完成或取消后再切换照片库`
    if (action === 'delete-asset') return `${prefix}云端对齐检查执行中，请先等待完成或取消后再删除照片`
    return `${prefix}云端对齐检查执行中，请先等待完成或取消后再删除照片库`
  }
  // 迁移会 spawn icloudpd 删云端并 rename 本地文件：切库会让 spawn 用错 cookie 目录、
  // rename 跨库移动，比对齐检查更危险，必须等它结束。
  if (isMigrateBusy()) {
    const prefix = tag(nameOf(null))
    if (action === 'switch') return `${prefix}视频迁移执行中，请先等待完成或停止后再切换照片库`
    if (action === 'delete-asset') return `${prefix}视频迁移执行中，请先等待完成或停止后再删除照片`
    return `${prefix}视频迁移执行中，请先等待完成或停止后再删除照片库`
  }
  // 在途扫描未完成时拒绝切换/删除（审查 P1）：旧扫描会在切库后继续经 getDb() 代理写入新库，
  // 其删除对账会把新库资产判为孤儿批量删除 → 数据记录被清空/污染
  if (scanProgress.status === 'scanning') {
    const prefix = tag(nameOf(null))
    if (action === 'switch') return `${prefix}照片库扫描进行中，请稍候再切换`
    if (action === 'delete-asset') return `${prefix}照片库扫描进行中，请稍候再删除照片`
    return `${prefix}照片库扫描进行中，请稍候再删除`
  }
  return null
}

/**
 * 切库 / 删激活库前的统一收尾（审查 C-15）。
 *
 * 为什么必须停认证会话：`startAuth` 时 cookieDir 就固定成当时那个库的目录，
 * 会话与库是绑定的。不停掉会出三件事：
 *   ① icloudpd 继续往旧库目录写 cookie（删库场景下是往一个马上要被删的目录写）；
 *   ② `GET /api/auth` 对新库的前端返回旧库的会话 —— 用户看到的「等待输验证码」
 *      其实是旧库的；
 *   ③ 用户在界面上输入的验证码经 `/api/auth/input` 转交给旧库会话。
 * 会话停掉后 `/api/auth` 返回 null，前端认证弹窗随之关闭。
 * 切库/删库都是用户显式操作，静默终止一个属于旧库的认证流程是符合预期的。
 *
 * 抽成导出函数同时便于单测：这是唯一能直接断言「切库会停认证」的入口
 * （switchToLibrary 是闭包内的私有函数）。
 */
export function prepareLibrarySwitch(): void {
  stopAuth()
  stopWatcher()
  clearThumbnailQueue()
  closeDb()
}

/**
 * 建库入参（阶段 2-3）。
 *
 * `name` 声明成 optional 是为了**保住原有文案**：改造前 `body?.name ?? ''` 再交给
 * `validateLibraryName`，所以「不传 name」与「传空串」都是「库名不能为空」。
 * 规则本身仍然只有 `validateLibraryName` 一处实现（它有自己的回归测试，
 * 见 db/libraries.test.ts 的 /g 状态性用例），这里只做形状 + 借用它的消息。
 */
const createLibraryBody = z
  .object({ name: z.string({ message: '库名不能为空' }).optional() })
  .superRefine((body, ctx) => {
    const error = validateLibraryName(body.name ?? '')
    if (error) ctx.addIssue({ code: 'custom', message: error, path: ['name'] })
  })

/**
 * 同步参数入参：只做**形状**校验，量值口径保持原样。
 *
 * - `detailCacheDays` 保持改造前的强校验（不小于 0），文案照旧；
 * - `untilFound` / `recentLimit` 只要求是数字：改造前它们由 `updateLibraryConfig`
 *   夹取（`max(1, …)` / `max(0, …)`），这里一旦改成 400，用户把输入框清空（0）
 *   就会从「自动纠正」变成「报错」，属于顺手改行为。
 */
const libraryConfigBody = z.object({
  untilFound: z.coerce.number({ message: 'untilFound 必须是数字' }).optional(),
  recentLimit: z.coerce.number({ message: 'recentLimit 必须是数字' }).optional(),
  detailCacheDays: z.coerce
    .number({ message: 'detailCacheDays 必须是不小于 0 的整数（0 = 永不自动清理）' })
    .int('detailCacheDays 必须是不小于 0 的整数（0 = 永不自动清理）')
    .min(0, 'detailCacheDays 必须是不小于 0 的整数（0 = 永不自动清理）')
    .optional(),
})

export async function registerLibraryRoutes(app: FastifyInstance): Promise<void> {
  const typed = app.withTypeProvider<ZodTypeProvider>()

  app.get('/api/libraries', async () => {
    const current = getCurrentLibrary()
    // token 在循环外算一次：同一次响应里所有库共享同一份状态快照，口径一致
    const token = countCacheToken()
    return {
      libraries: listLibraries().map((l) => ({
        ...toPublic(l),
        ...countAssetsCached(path.join(l.cache_dir, 'library.db'), token),
      })),
      activeId: current?.id ?? null,
    }
  })

  typed.post('/api/libraries', { schema: { body: createLibraryBody } }, async (request, reply) => {
    const name = request.body.name ?? ''
    const existing = listLibraries().find((l) => l.name === name.trim())
    if (existing) return sendError(reply, 409, '库名已存在', 'LIB_NAME_TAKEN')

    // P2-7：首次建库（当前无库）会触发激活切换（停 watcher/清队列/关 DB），
    // 与切库/删库同等需要过守卫，保持「写操作都过 guard」的一致契约。
    const willActivate = listLibraries().length === 0
    if (willActivate) {
      const busy = libraryBusyGuard('switch', { libraryName: busyLibraryName })
      if (busy) return reply.code(409).send({ error: busy })
    }

    const lib = createLibrary(name)
    // 仅首次建库（无任何库、createLibrary 内部会激活）需要切换上下文启动扫描；
    // 已有激活库时新建库不激活、不切换——主页面/下拉/设置中心的当前库保持不变
    if (lib.active === 1) {
      switchToLibrary(lib.id)
    }
    return reply.code(201).send({
      ok: true,
      library: toPublic(getLibraryById(lib.id)!),
      note: lib.active === 1 ? '已创建并激活；照片墙已切换，浏览器将刷新' : '已创建；当前照片库保持不变',
    })
  })

  typed.patch('/api/libraries/:id/active', { schema: { params: positiveIdParams } }, async (request, reply) => {
    const { id } = request.params
    const target = getLibraryById(id)
    if (!target) return reply.code(404).send({ error: '库不存在' })
    if (target.active === 1) return reply.send({ ok: true, activeId: id, unchanged: true })

    const busy = libraryBusyGuard('switch', { libraryName: busyLibraryName })
    if (busy) return reply.code(409).send({ error: busy })
    switchToLibrary(id)
    return reply.send({ ok: true, activeId: id })
  })

  /**
   * 更新单库同步参数：untilFound（增量：连续 N 个已存在则停，默认 20）
   *                       recentLimit（下载限量，0=全量不限，默认 0）
   * 环境变量 ICLOUDPD_RECENT 已废弃并移除（config.ts 不再读取），下载限量按库在此配置。
   */
  typed.patch(
    '/api/libraries/:id/config',
    { schema: { params: positiveIdParams, body: libraryConfigBody } },
    async (request, reply) => {
      const { id } = request.params
      const target = getLibraryById(id)
      if (!target) return reply.code(404).send({ error: '库不存在' })
      const body = request.body
      updateLibraryConfig(id, {
        untilFound: body.untilFound,
        recentLimit: body.recentLimit,
        detailCacheDays: body.detailCacheDays,
      })
      const updated = getLibraryById(id)!
      return reply.send({
        ok: true,
        config: {
          untilFound: updated.until_found,
          recentLimit: updated.recent_limit,
          detailCacheDays: updated.detail_cache_days,
        },
      })
    },
  )

  /**
   * 删除照片库（仅本地：注册 + 缓存；勾选时连同本地已下载照片副本一起删。云端 iCloud 不受影响）
   *
   * 删除范围说明（安全边界，用户确认弹窗同文案）：
   *   - 永远删除：meta.db 库注册 + server/cache/lib<id>（缩略图/library.db/stats/cookies 会话）
   *   - 可选删除（removePhotos=true）：PhotoLib/lib<id> 本地照片副本；云端原片不动
   *   - 绝不调用 icloudpd 删除类命令
   *
   * 约束：
   *   - 同步任务执行中 → 409（防止删到正在写入的目录）
   *   - 删除当前激活库 → 自动切到剩余库（id 最小）；删最后一个 → 回到无库状态（前端整页刷新走首次引导）
   */
  typed.delete('/api/libraries/:id', { schema: { params: positiveIdParams } }, async (request, reply) => {
    const { id } = request.params
    const lib = getLibraryById(id)
    if (!lib) return reply.code(404).send({ error: '库不存在' })

    const busy = libraryBusyGuard('delete', { libraryName: busyLibraryName })
    if (busy) return reply.code(409).send({ error: busy })
    // 走到这里必然无运行中任务；删除后清全局同步状态残留
    resetSyncState()

    const body = request.body as { removePhotos?: boolean } | null
    const removePhotos = body?.removePhotos === true
    const isActive = lib.active === 1
    /** 删除后要接管的库（删除前算好；无剩余库则为 null） */
    let next: ReturnType<typeof getLibraryById> = null

    // 删除激活库：先停认证/watcher / 清缩略图队列 / 关库 DB，避免删到打开的文件
    if (isActive) {
      prepareLibrarySwitch()
      // 对比报告与任务状态都绑定库：库被删/换掉后旧报告没有意义，留着只会指向不存在的资产
      clearActiveReport()
      resetCloudDiffState()
      // 迁移的预检结论与任务状态同样绑定当前库：换库后旧结论指向不存在的资产
      clearPrecheck()
      resetMigrateState()

      // R-02 修复（2026-10-28 竞态）：closeDb() 之后 config.dbPath 仍指向被删库，
      // 而下面的 fsp.rm 是异步的（缓存目录可能有几万个缩略图，耗时数十秒），
      // 这期间事件循环会让出 —— 前端每 5 秒的 /api/stats 轮询就会经 getDb() 的
      // ensureOpen() 在这个「正在被删」的目录里重新 mkdir + 建 library.db，
      // Windows 上删除已打开文件 → EPERM → 接口 500，且库只删了一半。
      //
      // 因此在任何 await 之前先把激活标记与 config 指向「下一个库」；
      // 没有剩余库时指向默认无库路径。这样后续所有 DB 访问都落在安全的库上，
      // 被删目录里不会再有人重建文件。
      next = listLibraries().filter((l) => l.id !== id)[0] ?? null
      if (next) {
        setActiveLibrary(next.id)
        applyLibraryPaths(next)
      } else {
        resetLibraryPaths()
      }
    }

    // 缓存目录（注册表记录 + 缩略图/DB/cookies）永远删。
    // 用异步 rm（libuv 线程池）而非 rmSync：大目录（缩略图可数十 GB）同步删除会阻塞事件循环，
    // 期间整个服务无响应（审查 P2）。
    // 删除失败也要把新库正常启动起来（否则服务处于「已切库但没监听」的半瘫状态），
    // 因此这里先捕获错误，收尾之后再决定返回码。
    //
    // maxRetries（2026-11-03）：Windows 上目录里有文件正被别的线程持有句柄时会 EPERM，
    // 而 fsp.rm 的默认 maxRetries 是 0 —— 一次失败直接抛，用户看到「删除库目录失败」
    // 却不知道重试一下就好。最现实的持有者就是仍在收尾的缩略图任务：删激活库时
    // prepareLibrarySwitch() 只把队列换代（clearThumbnailQueue），已经跑起来的
    // ≤8 个任务不会中断，sharp 写盘的毫秒级窗口可能正好和 rm 撞上。
    // 3 次线性退避（200 / 400 / 600ms，最坏多等 1.2 秒）足以吃掉这种瞬时占用。
    // 注意：只有 recursive:true 时这个选项才生效。
    const RM_RETRY = { maxRetries: 3, retryDelay: 200 } as const
    let deleteError: Error | null = null
    try {
      await fsp.rm(lib.cache_dir, { recursive: true, force: true, ...RM_RETRY })
      // 本地照片副本：仅勾选时删（云端原片不动）
      if (removePhotos) {
        await fsp.rm(lib.library_root, { recursive: true, force: true, ...RM_RETRY })
      } else {
        // 未勾选时：照片根若是建库预建的空目录（2026-10-28 起建库会预建），顺手清掉避免留空壳。
        // 用 rmdir（非递归）而不是 rm：目录里还有照片时必然抛 ENOTEMPTY，
        // 正好保证这条清理逻辑永远不会误删任何照片。
        try {
          await fsp.rmdir(lib.library_root)
        } catch {
          // 非空（有照片）或本就不存在 → 保持原样
        }
      }
      // 移除注册
      deleteLibrary(id)
    } catch (err) {
      deleteError = err as Error
      log.error(`[libraries] 删除库目录失败（记录保留，可重试）: ${deleteError.message}`)
    }

    if (isActive) {
      if (next) {
        // 上下文已在删除前切好，这里只需打开连接并启动扫描/监听
        getDb()
        void runScan('switch').catch((err) => {
          scanProgress.status = 'error'
          scanProgress.message = (err as Error).message
          log.error(`[libraries] 删除后切换扫描失败: ${(err as Error).message}`)
        })
        startWatcher()
        log.info(`[libraries] 已删除照片库 ${lib.name}，切换激活库: ${next.name}`)
        if (deleteError) return reply.code(500).send({ error: `删除库目录失败：${deleteError.message}` })
        return reply.send({ ok: true, activeId: next.id, remaining: listLibraries().length })
      }
      // 最后一个库：回到无库状态（config 路径已在删除前重置为默认，前端整页刷新 → 首次引导）
      log.info(`[libraries] 已删除最后一个照片库 ${lib.name}，回到无库状态`)
      if (deleteError) return reply.code(500).send({ error: `删除库目录失败：${deleteError.message}` })
      return reply.send({ ok: true, activeId: null, remaining: 0 })
    }

    if (deleteError) return reply.code(500).send({ error: `删除库目录失败：${deleteError.message}` })
    log.info(`[libraries] 已删除照片库 ${lib.name}`)
    return reply.send({ ok: true, activeId: getCurrentLibrary()?.id ?? null, remaining: listLibraries().length })
  })

  /**
   * 热切换激活库（共用逻辑）：
   * 停 watcher → 清缩略图队列 → 关旧 DB → 覆写 config → 重开新 DB → 增量扫描 → 启 watcher
   */
  function switchToLibrary(id: number): void {
    prepareLibrarySwitch()
    // 切库后同步状态复位（全局单例；否则新库 stats 会残留旧库的「同步完成/已下载 N 项」文案）
    resetSyncState()
    // 对比报告 / 回收区概览都按 cacheDir 归属，切库后旧报告必须丢弃（否则 runId 对不上新库）
    clearActiveReport()
    resetCloudDiffState()
    clearPrecheck()
    resetMigrateState()

    const lib = setActiveLibrary(id)
    applyLibraryPaths(lib)

    // 重开新库连接（建表/迁移），启动新库增量扫描
    getDb()
    void runScan('switch').catch((err) => {
      scanProgress.status = 'error'
      scanProgress.message = (err as Error).message
      log.error(`[libraries] 切换后扫描失败: ${(err as Error).message}`)
    })
    startWatcher()
    log.info(`[libraries] 已切换激活库: ${lib.name} (${lib.library_root})`)
  }
}
