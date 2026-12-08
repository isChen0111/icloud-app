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
import { parseOffset } from '../utils/paging.js'
import { type AssetSource, type AssetType, parseSourceParam, parseTypeParam } from '../utils/path.js'
import fs from 'node:fs'
import path from 'node:path'
import { deleteAssetById } from '../scanner/index.js'
import { getMovedIds } from '../migrate/store.js'
import { libraryBusyGuard } from './libraries.js'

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
   * DELETE /api/assets —— 批量删除资产（客户端删除功能，不可逆）
   * body: { ids: number[] }
   * 流程：
   *   ① 守卫：扫描 / 同步在途 → 409（R-16）
   *   ② 查 DB 拿 file_path / live_video（磁盘源文件位置）
   *   ③ 删磁盘源文件 —— 不存在（ENOENT）视为已删；其他失败（占用 / 权限）保留该资产 DB 行（R-15）
   *   ④ 事务删 DB 行 + FTS 索引 + 缩略图缓存（deleteAssetById）
   * 返回：全部成功 200；有文件删不掉 207 + failed 清单（前端据此提示"文件可能被占用"）
   * 联动：磁盘 unlink 会触发热监听 → 自动对账（幂等空转，秒级无害）
   */
  app.delete('/api/assets', async (req, reply) => {
    // ① 守卫（R-16）：扫描在途时删除会与删除对账互相踩（对账基于本轮遍历快照），
    //    同步在途时 icloudpd 正在写同一目录 —— 两者都等结束后再删。
    const busy = libraryBusyGuard('delete-asset')
    if (busy) return reply.code(409).send({ error: busy })

    const body = req.body as { ids?: unknown } | null
    const ids = Array.isArray(body?.ids)
      ? [...new Set(body.ids.map(Number).filter((n) => Number.isInteger(n) && n > 0))].slice(0, 1000)
      : []
    if (ids.length === 0) return reply.code(400).send({ error: 'ids required' })

    // ② 查磁盘路径（IN 占位符防注入）
    const placeholders = ids.map(() => '?').join(',')
    const rows = db
      .prepare(`SELECT id, file_path, live_video FROM assets WHERE id IN (${placeholders})`)
      .all(...ids) as { id: number; file_path: string; live_video: string | null }[]

    // ③ 删磁盘源文件（严格语义，R-15）：任一文件删除失败（非 ENOENT）→ 保留该资产的 DB 行。
    //    旧实现「文件删不掉也删记录」，结果是文件残留、记录消失，下次扫描以新 id 复活，
    //    用户的忽略/失败状态随之丢失；且照片墙看不出"其实没删干净"。
    const unlinkFailedIds = new Set<number>()
    const failed: { id: number; path: string; code: string }[] = []
    for (const r of rows) {
      const fails = unlinkAssetFiles(config.libraryRoot, r.id, [r.file_path, r.live_video])
      if (fails.length > 0) {
        unlinkFailedIds.add(r.id)
        failed.push(...fails)
        for (const f of fails) console.error(`[delete] 源文件删除失败 ${f.path} (${f.code})`)
      }
    }

    // ④ 事务删 DB + FTS + 缓存（仅删文件确实处理干净的行）
    const deletable = filterDeletable(rows, unlinkFailedIds)
    const delTx = db.transaction((existIds: number[]) => {
      for (const id of existIds) deleteAssetById(id)
    })
    delTx(deletable.map((r) => r.id))

    return reply.code(failed.length > 0 ? 207 : 200).send({
      deleted: deletable.length,
      missing: ids.length - rows.length,
      unlinkFail: failed.length,
      failed,
    })
  })
}
