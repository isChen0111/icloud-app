/**
 * 资产路由
 *
 * GET  /api/assets              照片墙分页（cursor 续载 / offset 跳页，月份聚合见 stats.ts）
 * GET  /api/assets/:id          详情 + 前后邻居 id（详情页轮播预加载）
 * DELETE /api/assets            批量删除（云端 + 本机，见 assets/deleteFlow.ts）
 *
 * 阶段 3-7 瘦身：DTO、游标、磁盘操作、删除流程全部挪进 `assets/`，
 * 这里只剩参数解析、守卫与状态码翻译 —— 判错会丢数据的逻辑都要能被单测直接调。
 */
import type { FastifyInstance } from 'fastify'
import { getDb } from '../db/index.js'
import { config } from '../config.js'
import { libraryPaths } from '../core/libraryRuntime.js'
import { parseOffset } from '../utils/paging.js'
import { type AssetSource, type AssetType, parseSourceParam, parseTypeParam } from '../utils/path.js'
import { type AssetDetailRow, type AssetRow, EMPTY_MOVED_IDS, toDto, toDtoList } from '../assets/dto.js'
import { decodeCursor, encodeCursor } from '../assets/cursor.js'
import { endAssetDelete, parseDeleteBody, runAssetDelete, tryBeginAssetDelete } from '../assets/deleteFlow.js'
import { getMovedIds } from '../migrate/store.js'
import { isMigrateBusy } from '../migrate/state.js'
import { busyLibraryName } from './libraries.js'
import { assertIdle } from '../core/jobs.js'

/** 照片墙排序键：UTC 绝对时刻（taken_at_utc，NOT NULL） */
const SORT_UTC = 'taken_at_utc'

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
    // idx_assets_source_date 与 idx_assets_type_date 两条「等值列 + 排序」索引（v9 起按 taken_at_utc 排序）；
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
    // 已确认的重复项（3.5-15）默认不展示：dup_of 非空 = 用户已确认它和另一条是同一张。
    // 只影响查询，文件仍在盘上；撤销标记即恢复。
    filterConds.push('dup_of IS NULL')
    const filterCond = filterConds.length ? `${filterConds.join(' AND ')} AND ` : ''
    const filterWhere = filterConds.length ? `WHERE ${filterConds.join(' AND ')}` : ''
    // 没有来源/类型筛选时，SQLite 容易因为 dup_of IS NULL 去选 idx_assets_dup_of 再临时排序
    // （实测 12k 行约 4.9ms/次，按序扫 idx_assets_taken_utc 约 0.5ms/次）。
    // 这里显式指定排序索引；有筛选时沿用 source/type 的「等值 + UTC 排序」索引，不加 hint。
    const indexHint = filterArgs.length === 0 ? 'INDEXED BY idx_assets_taken_utc' : ''

    // 优先游标模式（滚动续载）；提供 offset 时走跳页模式（日期定位）。
    // 游标用行值比较 (taken_at_utc, id) < (?, ?)，与 OR 写法语义相同，但索引能走范围搜索。
    const rows = (
      cursor
        ? db
            .prepare(
              `SELECT * FROM assets ${indexHint}
               WHERE ${filterCond}(taken_at_utc, id) < (?, ?)
               ORDER BY ${SORT_UTC} DESC, id DESC LIMIT ?`,
            )
            .all(...filterArgs, cursor.dateTaken, cursor.id, limit + 1)
        : db
            .prepare(
              `SELECT * FROM assets ${indexHint} ${filterWhere}
               ORDER BY ${SORT_UTC} DESC, id DESC LIMIT ? OFFSET ?`,
            )
            .all(...filterArgs, limit + 1, offset)
    ) as AssetRow[]

    const hasMore = rows.length > limit
    const page = rows.slice(0, limit)
    const last = page[page.length - 1]
    // 迁移台账只在页内有 import 行时读取，由路由层取一次后交给纯 DTO 组装
    const movedIds = page.some((r) => r.source === 'import') ? getMovedIds() : EMPTY_MOVED_IDS

    return reply.send({
      items: toDtoList(page, movedIds),
      offset, // 本页在全局倒序流中的起始位置（前端跳转后记录，供下一次续载定位）
      // 还有下一页时，用本页最后一条的位置编码游标（offset 跳页后同样无缝接续）
      nextCursor: hasMore && last ? encodeCursor(last.taken_at_utc, last.id) : null,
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
    // 与照片墙同口径：已确认的重复项不参与邻居与「第 N / total 项」的计算
    filterConds.push('dup_of IS NULL')
    const filterCond = filterConds.length ? `${filterConds.join(' AND ')} AND ` : ''
    const filterWhere = filterConds.length ? `WHERE ${filterConds.join(' AND ')}` : ''

    // 前一张 = 更新的一张；(UTC 时刻, id) 字典序更大。
    // 同时取邻居的 file_mtime：前端详情页预取/预热大图需要拼与详情一致的 rev URL。
    // 行值比较与 OR 写法语义相同，但能直接走 idx_assets_taken_utc 的索引范围，
    // 避免 MULTI-INDEX OR + 临时排序（EXPLAIN QUERY PLAN 已验证）。
    const rowSort = row.taken_at_utc
    const prev = db
      .prepare(
        `SELECT id, file_mtime FROM assets
         WHERE ${filterCond}(${SORT_UTC}, id) > (?, ?)
         ORDER BY ${SORT_UTC} ASC, id ASC LIMIT 1`,
      )
      .get(...filterArgs, rowSort, row.id) as { id: number; file_mtime: number | null } | undefined

    // 后一张 = 更旧的一张
    const next = db
      .prepare(
        `SELECT id, file_mtime FROM assets
         WHERE ${filterCond}(${SORT_UTC}, id) < (?, ?)
         ORDER BY ${SORT_UTC} DESC, id DESC LIMIT 1`,
      )
      .get(...filterArgs, rowSort, row.id) as { id: number; file_mtime: number | null } | undefined

    // 实况照片的播放视频相对路径（供前端拼 /api/video/stream）
    const liveVideo = row.live_video ?? null

    // 序号 / 总数（顶栏 "第 N / total 项"）：照片墙按 (taken_at_utc DESC, id DESC) 倒序流，
    // 排在该资产之前（更新）的数量 = 序号 - 1。走 idx_assets_taken_utc 索引，毫秒级。
    // 带来源 / 类型筛选时口径必须一致，否则「筛了 iCloud 或实况，顶栏却显示全库总数」。
    const total = (
      db.prepare(`SELECT COUNT(*) AS c FROM assets ${filterWhere}`).get(...filterArgs) as { c: number }
    ).c
    const before = (
      db
        .prepare(
          `SELECT COUNT(*) AS c FROM assets
           WHERE ${filterCond}(${SORT_UTC}, id) > (?, ?)`,
        )
        .get(...filterArgs, rowSort, row.id) as { c: number }
    ).c

    const movedIds = row.source === 'import' ? getMovedIds() : EMPTY_MOVED_IDS
    return reply.send({
      ...toDto(row, movedIds),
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
    if (!tryBeginAssetDelete()) {
      return reply.code(409).send({ error: '上一批删除还在进行中，请等它完成后再删' })
    }
    // 上锁后必须保证解锁：挂在响应结束事件上，任何提前返回都会走到（漏一次这个库就删不了照片）
    reply.raw.once('finish', endAssetDelete)
    reply.raw.once('close', endAssetDelete)

    const { ids, wantCloud } = parseDeleteBody(req.body)
    if (ids.length === 0) return reply.code(400).send({ error: 'ids required' })

    // 库快照：这次删除自始至终只认这一个库（详见 assets/deleteFlow.ts 的说明）
    const result = await runAssetDelete(libraryPaths(), ids, wantCloud)
    return reply.code(result.status).send(result.body)
  })
}
