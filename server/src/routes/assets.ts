/**
 * 资产查询路由
 *
 * GET /api/assets?cursor=<base64>&limit=100
 *   照片墙分页：按 拍摄时间倒序 稳定分页（滚动续载）。
 *   游标 = base64("date_taken|id")，比「offset 偏移」更稳（新增照片不会错位）。
 *
 * GET /api/assets?offset=<N>&limit=100
 *   按全局序号跳页（日期快速定位用）：offset = 该位置之前的资产总数。
 *   跳转后 nextCursor 仍有效，可无缝接续滚动。
 *
 * （月份聚合见 /api/dates，位于 stats.ts）
 *
 * GET /api/assets/:id
 *   单个资产详情 + 前后邻居 id（详情页轮播预加载用）。
 */
import type { FastifyInstance } from 'fastify'
import { getDb } from '../db/index.js'
import { config } from '../config.js'
import { libraryPaths } from '../core/libraryRuntime.js'
import { parseOffset } from '../utils/paging.js'
import { type AssetSource, type AssetType, parseSourceParam, parseTypeParam } from '../utils/path.js'
import fs from 'node:fs'
import path from 'node:path'
import { deleteAssetById } from '../scanner/index.js'
import { markSelfUnlinks } from '../scanner/watcher.js'
import { getMovedIds } from '../migrate/store.js'
import { removeCloudCopies, type RemovalAsset, type RemovalOutcome } from '../assets/cloudRemoval.js'
import { isMigrateBusy } from '../migrate/state.js'
import { busyLibraryName } from './libraries.js'
import { assertIdle } from '../core/jobs.js'
import { createLogger } from '../core/logger.js'

const log = createLogger('assets')

/**
 * 删除互斥：同一时刻只允许一个 DELETE 在跑。
 *
 * `assertIdle` 只管「扫描 / 同步 / 云端对齐 / 迁移 / 导入」那几种忙碌，管不到
 * 删除自己。两个删除并发进来会各自构造清单、各自 spawn 一个 icloudpd、共用同一个
 * cookie 目录和会话，清单与令牌都会互相打乱。前端虽有 `deleting` 拦截，但那只是
 * UI 层的一道门，接口必须自己守住。
 *
 * 释放挂在 reply 的 finish/close 上，而不是在每个 return 前手动解锁——后者迟早会
 * 被新加的提前返回漏掉，一旦漏掉这个库就再也删不了照片了。
 */
let assetDeleteInFlight = false

/** 输出给前端的资产结构（不含内部状态字段） */
export interface AssetDto {
  id: number
  type: 'photo' | 'video' | 'live'
  filename: string
  dateTaken: string
  /** 来源子树：icloud | import（前端据此打标/校验筛选口径） */
  source: AssetSource
  /**
   * 「云端还有没有这份东西」——由本地可判据算出，不查云端。
   *
   * - `cloud`    在云端目录（icloud/），云端有什么本机就有什么
   * - `migrated` 在导入目录，且迁移台账记着它是从云端搬下来的（云端原片已删）
   * - `local`    在导入目录，台账里没有（其他设备导入 / 上传，从未上过云端）
   *
   * 为什么不实时问 iCloud：那需要联网 + 一次清单请求，而照片墙每滚一屏都要判一次，
   * 且判据会随云端变化而「昨天还准、今天骗人」。宁可只给能站得住的三态。
   */
  provenance: Provenance
  width: number | null
  height: number | null
  duration: number | null
  orientation: number | null
  gpsLat: number | null
  gpsLon: number | null
  // 注意：这里曾经返回 thumbUrl: `/api/thumb/<id>`。它是死字段（前端一律用
  // api/client.ts 的 thumbUrl() 现拼），而且**不带 size/rev/lib**——任何人顺手用了
  // 它就会绕过缓存键与库作用域，切库后拿到别的库的缩略图。已删除，不要加回来。
  /** 缓存版本号（F-03 修复）：源文件 mtimeMs。文件被覆盖后 mtime 变化 → 前端 URL rev 变化 → 浏览器强制拉取新缩略图 */
  rev: number
}

/** 三态「云端还有没有」，见 AssetDto.provenance */
export type Provenance = 'cloud' | 'migrated' | 'local'

/**
 * 由「来源子树 + 迁移台账」推出三态。
 *
 * 台账那一半只在导入目录下才需要查：`icloud/` 里不可能有迁移产物（迁移是搬出去的）。
 */
export function resolveProvenance(source: AssetSource, id: number, moved: Set<number>): Provenance {
  if (source === 'icloud') return 'cloud'
  return moved.has(id) ? 'migrated' : 'local'
}

/** 数据库行类型（assets 表，better-sqlite3 的 .all() 返回 unknown[]，需显式断言） */
export interface AssetRow {
  id: number
  type: string
  filename: string
  date_taken: string
  source: string | null
  width: number | null
  height: number | null
  duration: number | null
  orientation: number | null
  gps_lat: number | null
  gps_lon: number | null
  file_mtime: number | null
}

/** 详情查询行：列表字段 + 实况视频路径（详情接口 SELECT *，全字段） */
interface AssetDetailRow extends AssetRow {
  live_video: string | null
}

/** 输出给前端的资产结构（不含内部状态字段）；导出供 search 路由复用 */
export function toDto(row: AssetRow): AssetDto {
  // 历史行在启动回填完成前可能还是 NULL；按路径兜底，语义与回填口径一致
  const source: AssetSource = row.source === 'import' ? 'import' : 'icloud'
  return {
    id: row.id,
    type: row.type as AssetDto['type'],
    filename: row.filename,
    dateTaken: row.date_taken,
    source,
    // 台账读取走缓存（getMovedIds），每行只是一次 Set.has，不读盘
    provenance: resolveProvenance(source, row.id, getMovedIds()),
    width: row.width,
    height: row.height,
    duration: row.duration,
    orientation: row.orientation,
    gpsLat: row.gps_lat,
    gpsLon: row.gps_lon,
    rev: row.file_mtime ?? 0,
  }
}

/** 编码分页游标 */
function encodeCursor(dateTaken: string, id: number): string {
  return Buffer.from(`${dateTaken}|${id}`).toString('base64url')
}

/**
 * 删除单个资产的磁盘源文件（主文件 + 实况视频），返回未能删除的文件清单。
 *
 * - ENOENT（文件本来就不在）视为删除成功：用户手动删过 / 上次删了一半，都不该阻塞记录清理
 * - 其他错误（EPERM 占用、权限不足）原样报告，调用方据此**保留该资产的 DB 行**（R-15）
 *
 * 抽成独立函数并允许注入 unlink，便于单测模拟"文件被占用"而无需真的锁文件。
 */
export function unlinkAssetFiles(
  root: string,
  assetId: number,
  rels: (string | null)[],
  unlink: (p: string) => void = (p) => fs.unlinkSync(p),
): { id: number; path: string; code: string }[] {
  const failed: { id: number; path: string; code: string }[] = []
  for (const rel of rels) {
    if (!rel) continue
    try {
      unlink(path.join(root, rel))
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? 'UNKNOWN'
      if (code === 'ENOENT') continue
      failed.push({ id: assetId, path: rel, code })
    }
  }
  return failed
}

/** 过滤出「文件已处理干净、可以删 DB 行」的资产（R-15 的另一半不变量） */
export function filterDeletable<T extends { id: number }>(rows: T[], failedIds: Set<number>): T[] {
  return rows.filter((r) => !failedIds.has(r.id))
}

/**
 * 决定「哪些资产的 DB 行可以删」——**两个条件缺一不可**：
 *   ① 在 `allowed` 里：云端已确认删除，或本来就是 import 组
 *   ② 不在 `unlinkFailedIds` 里：本地文件确实处理干净了
 *
 * 为什么单独抽成函数而不是在路由里过滤两次：
 *   这里是数据安全的分水岭，也是最容易被改坏的一行。抽出来才能用单测钉死：
 *   「云端没删成的条目，即使 unlink 阶段被跳过（因此不在 unlinkFailedIds 里），
 *    也绝不能进 deletable」。
 *   2026-12-09 的实测事故就是漏了 ①：云端失败 → 跳过 unlink → 不在 unlinkFailedIds
 *   → 被判成可删 → DB 行被删而磁盘文件还在 → 文件变孤儿，下次扫描以新 id 复活。
 */
export function selectDeletable<T extends { id: number }>(
  rows: T[],
  allowed: Set<number>,
  unlinkFailedIds: Set<number>,
): T[] {
  return filterDeletable(
    rows.filter((r) => allowed.has(r.id)),
    unlinkFailedIds,
  )
}

/**
 * 解码分页游标；失败返回 null（视为首页）
 */
function decodeCursor(cursor: string | undefined): { dateTaken: string; id: number } | null {  if (!cursor) return null
  try {
    const [dateTaken, id] = Buffer.from(cursor, 'base64url').toString('utf8').split('|')
    if (!dateTaken || !id) return null
    const idNum = Number(id)
    if (!Number.isInteger(idNum) || idNum <= 0) return null
    return { dateTaken, id: idNum }
  } catch {
    return null
  }
}

export async function registerAssetRoutes(app: FastifyInstance): Promise<void> {
  const db = getDb()

  /** 照片墙分页：返回 { items, nextCursor, offset } */
  app.get('/api/assets', async (req, reply) => {
    const query = req.query as {
      cursor?: string
      limit?: string
      offset?: string
      source?: string
      type?: string
    }
    const limit = query.limit === undefined ? config.pageSize : Number(query.limit)
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
      return reply.code(400).send({ error: 'limit must be an integer between 1 and 500' })
    }
    const { source, error: sourceError } = parseSourceParam(query.source)
    if (sourceError) return reply.code(400).send({ error: sourceError })
    const { type, error: typeError } = parseTypeParam(query.type)
    if (typeError) return reply.code(400).send({ error: typeError })
    const cursor = decodeCursor(query.cursor)
    // offset 校验（与 search 路由共用 parseOffset，口径一致）：
    // 非有限值（NaN / Infinity）归 0、负数归 0、小数向下取整、上限 1e6。
    // R-23：旧实现 `... || 0` 兜不住 Infinity（truthy）→ 绑定 SQLite OFFSET 报错 500。
    const offset = parseOffset(query.offset)
    // 来源 / 类型都是等值过滤，且两个维度是 AND 关系。分别有
    // idx_assets_source_date 与 idx_assets_type_date 两条「等值列 + 排序」索引；
    // 组合时 SQLite 会挑一条按序扫、另一条当残余过滤，**都不需要临时排序**。
    // 任意组合（只用其一、两个都用、都不用）都只是拼等值条件，不能用表达式过滤。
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
    const filterCond = filterConds.length ? `${filterConds.join(' AND ')} AND ` : ''
    const filterWhere = filterConds.length ? `WHERE ${filterConds.join(' AND ')}` : ''

    // 优先游标模式（滚动续载）；提供 offset 时走跳页模式（日期定位）
    const rows = (
      cursor
        ? db
            .prepare(
              `SELECT * FROM assets
               WHERE ${filterCond}((date_taken < ?) OR (date_taken = ? AND id < ?))
               ORDER BY date_taken DESC, id DESC LIMIT ?`,
            )
            .all(...filterArgs, cursor.dateTaken, cursor.dateTaken, cursor.id, limit + 1)
        : db
            .prepare(
              `SELECT * FROM assets ${filterWhere}
               ORDER BY date_taken DESC, id DESC LIMIT ? OFFSET ?`,
            )
            .all(...filterArgs, limit + 1, offset)
    ) as AssetRow[]

    const hasMore = rows.length > limit
    const page = rows.slice(0, limit)
    const last = page[page.length - 1]

    return reply.send({
      items: page.map(toDto),
      offset, // 本页在全局倒序流中的起始位置（前端跳转后记录，供下一次续载定位）
      // 还有下一页时，用本页最后一条的位置编码游标（offset 跳页后同样无缝接续）
      nextCursor: hasMore && last ? encodeCursor(last.date_taken, last.id) : null,
    })
  })


  /** 单个资产详情 + 前后邻居 id */
  app.get('/api/assets/:id', async (req, reply) => {
    const idNum = Number((req.params as { id: string }).id)
    if (!Number.isInteger(idNum) || idNum <= 0) return reply.code(400).send({ error: 'invalid id' })
    const q = req.query as { source?: string; type?: string }
    const { source: filterSource, error: sourceError } = parseSourceParam(q.source)
    if (sourceError) return reply.code(400).send({ error: sourceError })
    const { type: filterType, error: typeError } = parseTypeParam(q.type)
    if (typeError) return reply.code(400).send({ error: typeError })
    const row = db.prepare(`SELECT * FROM assets WHERE id = ?`).get(idNum) as AssetDetailRow | undefined

    if (!row) {
      return reply.code(404).send({ error: 'asset not found' })
    }

    // 筛选口径只对「当前资产本身也属于该来源 / 该类型」时生效。
    // 否则用户在详情页停留期间切了筛选，会出现「第 1 / 0 项」这种自相矛盾的读数。
    // 来源与类型各自独立判断：只筛「实况」时，当前这张照片即便来源对得上也不该算子集，
    // 反之亦然——两个维度都要各自"当前项确实属于它"才生效。
    const rowSource: AssetSource = row.source === 'import' ? 'import' : 'icloud'
    const source = filterSource === rowSource ? filterSource : undefined
    const rowType: AssetType = row.type === 'video' ? 'video' : row.type === 'live' ? 'live' : 'photo'
    const type = filterType === rowType ? filterType : undefined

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
    const filterCond = filterConds.length ? `${filterConds.join(' AND ')} AND ` : ''
    const filterWhere = filterConds.length ? `WHERE ${filterConds.join(' AND ')}` : ''

    // 前一张 = 更新的一张；(date_taken, id) 字典序更大。
    // 同时取邻居的 file_mtime：前端详情页预取/预热大图需要拼与详情一致的 rev URL。
    const prev = db
      .prepare(
        `SELECT id, file_mtime FROM assets
         WHERE ${filterCond}((date_taken > ?) OR (date_taken = ? AND id > ?))
         ORDER BY date_taken ASC, id ASC LIMIT 1`,
      )
      .get(...filterArgs, row.date_taken, row.date_taken, row.id) as
      | { id: number; file_mtime: number | null }
      | undefined

    // 后一张 = 更旧的一张
    const next = db
      .prepare(
        `SELECT id, file_mtime FROM assets
         WHERE ${filterCond}((date_taken < ?) OR (date_taken = ? AND id < ?))
         ORDER BY date_taken DESC, id DESC LIMIT 1`,
      )
      .get(...filterArgs, row.date_taken, row.date_taken, row.id) as
      | { id: number; file_mtime: number | null }
      | undefined

    // 实况照片的播放视频相对路径（供前端拼 /api/video/stream）
    const liveVideo = row.live_video ?? null

    // 序号 / 总数（顶栏 "第 N / total 项"）：照片墙按 (date_taken DESC, id DESC) 倒序流，
    // 排在该资产之前（更新）的数量 = 序号 - 1。走 idx_assets_date 索引，毫秒级。
    // 带来源 / 类型筛选时口径必须一致，否则「筛了 iCloud 或实况，顶栏却显示全库总数」。
    const total = (
      db
        .prepare(`SELECT COUNT(*) AS c FROM assets ${filterWhere}`)
        .get(...filterArgs) as { c: number }
    ).c
    const before = (
      db
        .prepare(
          `SELECT COUNT(*) AS c FROM assets
           WHERE ${filterCond}((date_taken > ?) OR (date_taken = ? AND id > ?))`,
        )
        .get(...filterArgs, row.date_taken, row.date_taken, row.id) as { c: number }
    ).c

    return reply.send({
      ...toDto(row),
      liveVideo,
      prevId: prev?.id ?? null,
      nextId: next?.id ?? null,
      // 邻居缓存版本（file_mtime）：前端预取大图 URL 与详情实际 URL 保持一致
      prevRev: prev?.file_mtime ?? null,
      nextRev: next?.file_mtime ?? null,
      position: before + 1,
      total,
    })
  })

  /**
   * DELETE /api/assets —— 批量删除资产
   * body: { ids: number[], deleteCloud?: boolean }
   *
   * 为什么要碰云端（2026-12-09）：云端目录（`icloud/`）里的照片只删本机没有意义——
   * 下次同步会把它拉回来，对齐检查也会把它标成「云端独有」。用户在电脑前顺手删掉
   * 不要的东西，云端那份必须一起删，否则等于没删。
   *
   * 这个功能**不是为了腾空间**：删除进 iCloud「最近删除」，30 天内仍占配额、可恢复，
   * 想立刻释放配额得用户自己去清空最近删除（本接口绝不代劳，见 args.ts 禁用 --auto-delete）。
   *
   * 流程：
   *   ① 守卫：扫描 / 同步 / 迁移在途 → 409（R-16）
   *   ② 查 DB，按 source 分流：import 组直接删本地；icloud 组先问云端
   *   ③ deleteCloud 且存在 icloud 组 → 预检 + 真删（见 assets/cloudRemoval.ts）
   *   ④ **只删「云端已确认删除」与「import 组」的本地文件**（安全底线，见下）
   *   ⑤ 事务删 DB 行 + FTS + 缩略图缓存（deleteAssetById）
   *
   * 安全底线：云端没删成功的条目，本地文件与 DB 行一律保留。
   * 否则会留下「本地没了、云端还在」，下次同步又拉回来——比不删更糟。
   *
   * deleteCloud 缺省为 false：详情页等旧调用方不传时行为与以前完全一致（只删本地），
   * 不会因为升级而突然开始删云端。
   */
  app.delete('/api/assets', async (req, reply) => {
    // ① 守卫（R-16）：扫描在途时删除会与删除对账互相踩（对账基于本轮遍历快照），
    //    同步在途时 icloudpd 正在写同一目录 —— 两者都等结束后再删。
    const busy = assertIdle('delete-asset', { nameOf: busyLibraryName })
    if (busy) return reply.code(409).send({ error: busy })
    // 迁移会删云端并搬文件，与本接口共用同一个 iCloud 账号与 cookie：并发会互相打乱清单
    if (isMigrateBusy()) return reply.code(409).send({ error: '视频迁移正在进行，请结束后再删除' })
    // 上一批还没删完（同一份清单文件、同一个 icloudpd 会话），并发会互相打乱
    if (assetDeleteInFlight) {
      return reply.code(409).send({ error: '上一批删除还在进行中，请等它完成后再删' })
    }

    const body = req.body as { ids?: unknown; deleteCloud?: unknown } | null
    const ids = Array.isArray(body?.ids)
      ? [...new Set(body.ids.map(Number).filter((n) => Number.isInteger(n) && n > 0))].slice(0, 1000)
      : []
    if (ids.length === 0) return reply.code(400).send({ error: 'ids required' })
    const wantCloud = body?.deleteCloud === true
    /**
     * 本次删除所属的库（阶段 3-4）。
     *
     * 一个删除请求要跑 icloudpd（秒级到分钟级），期间切库的话，后半段若各层再去问
     * 「当前库是谁」，就会拿新库的根目录去 unlink 旧库的相对路径 —— 越界保护会全部拦下，
     * 表现为「删了一半、另一半报 404」。所以整段只认这一份快照。
     */
    const lib = libraryPaths()

    // 参数校验通过后才上锁（400 不该占住锁），响应结束即释放
    assetDeleteInFlight = true
    const releaseDelete = (): void => {
      assetDeleteInFlight = false
    }
    reply.raw.once('finish', releaseDelete)
    reply.raw.once('close', releaseDelete)

    // ② 查行（IN 占位符防注入）。filename / size / date_taken 是云端三键匹配的全部依据；
    //    file_mtime 只用于「删云端前确认本机这份没被换过」（见 media/localVerify.ts）
    const placeholders = ids.map(() => '?').join(',')
    const rows = db
      .prepare(
        `SELECT id, file_path, live_video, filename, file_size, file_mtime, date_taken, source
           FROM assets WHERE id IN (${placeholders})`,
      )
      .all(...ids) as {
      id: number
      file_path: string
      live_video: string | null
      filename: string
      file_size: number
      file_mtime: number | null
      date_taken: string
      source: string
    }[]

    const removal: RemovalAsset[] = rows.map((r) => ({
      id: r.id,
      filename: r.filename,
      filePath: r.file_path,
      absPath: path.join(lib.root, r.file_path),
      liveVideo: r.live_video,
      size: r.file_size,
      mtime: r.file_mtime,
      dateTaken: r.date_taken,
      source: r.source === 'import' ? 'import' : 'icloud',
    }))

    // ③ 云端那一半（只对 icloud 组生效；import 组在函数内直接判 skipped）
    let outcomes: RemovalOutcome[] = removal.map((a) => ({
      id: a.id,
      filename: a.filename,
      source: a.source,
      local: a.source === 'import' ? 'deleted' : 'skipped',
      cloud: 'skipped',
    }))
    let cloudDeleted = 0
    let localAllowed = removal.filter((a) => a.source === 'import').map((a) => a.id)

    if (wantCloud) {
      const res = await removeCloudCopies(removal)
      outcomes = res.outcomes
      cloudDeleted = res.cloudDeleted
      localAllowed = res.localDeletable
      if (res.error) {
        // 一条都没动：整体报错。needAuth 时给 409，前端据此引导去设置中心登录
        // 云端这一半失败时前端只弹一次提示，关掉就没了；日志里留一份原始原因，
        // 含 icloudpd 的 stderr 尾巴（超时 / 拒绝清单 / 没有汇总行都在这里）
        log.warn(`[delete] 云端未删除（选了 ${ids.length} 条，本机未动）：${res.error}`)
        return reply
          .code(res.needAuth ? 409 : 502)
          .send({ error: res.error, cloudFailed: true, outcomes: res.outcomes })
      }
    } else {
      // 不碰云端：只删本地（含 icloud 组，与升级前行为一致）
      localAllowed = removal.map((a) => a.id)
    }

    // ④ 只删允许删的那部分本地文件（严格语义，R-15：删不掉就保留 DB 行）
    const allowed = new Set(localAllowed)
    // 先登记「这批文件是我自己删的」：下面 unlink 出来的事件会被热监听吞掉，
    // 不再触发一轮必然空转的全库扫描（⑤ 在同一请求里已同步删掉 DB 行 + FTS +
    // 缩略图，删完库与 DB 就是一致的）。只登记、不预判成败：删失败的文件不会
    // 产生事件，计数留给白名单 TTL 自己过期。
    markSelfUnlinks(
      rows
        .filter((r) => allowed.has(r.id))
        .flatMap((r) =>
          [r.file_path, r.live_video].map((rel) => (rel ? path.join(lib.root, rel) : null)),
        ),
    )
    const unlinkFailedIds = new Set<number>()
    const failed: { id: number; path: string; code: string }[] = []
    for (const r of rows) {
      if (!allowed.has(r.id)) continue
      const fails = unlinkAssetFiles(lib.root, r.id, [r.file_path, r.live_video])
      if (fails.length > 0) {
        unlinkFailedIds.add(r.id)
        failed.push(...fails)
        for (const f of fails) log.error(`[delete] 源文件删除失败 ${f.path} (${f.code})`)
      }
    }

    // ⑤ 事务删 DB + FTS + 缓存（仅删「允许删」且「文件处理干净」的行）
    //
    // 必须走 selectDeletable：`rows` 是全部选中行，里面既有「云端没删成、刻意保留」
    // 的条目，也有「清单构造失败、整条不动」的条目。它们在上面的循环里被
    // `if (!allowed.has(r.id)) continue` 跳过了 unlink，因此**不会**出现在
    // `unlinkFailedIds` 里；若直接拿 `rows` 过滤，它们就会被判成「可删」，
    // DB 行被删而磁盘文件还在——文件变孤儿，下次扫描以新 id 复活。
    // 这正是 2026-12-09 实测里「云端失败、本地却被删」的成因，别再只改上半截。
    const deletable = selectDeletable(rows, allowed, unlinkFailedIds)
    const delTx = db.transaction((existIds: number[]) => {
      for (const id of existIds) deleteAssetById(id)
    })
    delTx(deletable.map((r) => r.id))

    // 把本地结果回填进逐条结论，前端一次拿到两半的状态
    const unlinkFailBy = new Map<number, string>()
    for (const f of failed) if (!unlinkFailBy.has(f.id)) unlinkFailBy.set(f.id, f.code)
    const keptIds = new Set(deletable.map((r) => r.id))
    for (const o of outcomes) {
      if (o.local === 'skipped' && allowed.has(o.id)) {
        o.local = keptIds.has(o.id) ? 'deleted' : 'failed'
        if (!keptIds.has(o.id)) o.note = `本地文件删除失败（${unlinkFailBy.get(o.id) ?? '未知错误'}），文件仍在原处`
      } else if (o.local === 'deleted' && !keptIds.has(o.id)) {
        // import 组预填的 deleted 与实际结果对齐（例如被占用）
        o.local = 'failed'
        o.note = `本地文件删除失败（${unlinkFailBy.get(o.id) ?? '未知错误'}），文件仍在原处`
      }
    }

    const anyFailure = failed.length > 0 || outcomes.some((o) => o.cloud === 'failed')

    // 删除是破坏性操作，成功也留一条：请求日志只有 `DELETE /api/assets 200`，
    // 看不出删了哪几条、云端删没删。事后想查「这张什么时候没的」只能靠这一行。
    // ids 截前 20 条，避免一次删上千张时把日志撑成一行几 KB。
    const idPreview = deletable.slice(0, 20).map((r) => r.id).join(',')
    log.info(
      `[delete] 删除 ${deletable.length}/${ids.length} 条（云端 ${cloudDeleted}，本机失败 ${failed.length}，已不存在 ${ids.length - rows.length}）` +
        (deletable.length > 0 ? ` ids=${idPreview}${deletable.length > 20 ? '…' : ''}` : ''),
    )

    return reply.code(anyFailure ? 207 : 200).send({
      deleted: deletable.length,
      cloudDeleted,
      missing: ids.length - rows.length,
      unlinkFail: failed.length,
      failed,
      outcomes,
    })
  })
}
