/**
 * 搜索路由（P2 落地：FTS5 trigram 全文搜索）
 *
 * GET /api/search?q=<关键词>&limit=200&offset=0
 *   对 文件名 + 拍摄时间 两列做子串匹配，返回时间倒序的资产列表。
 *
 * 搜索结果照片墙化（P2+ 搜索虚拟滚动）：
 *  - offset 跳页分页：匹配集视为一条「全局倒序流」，与照片墙 /api/assets?offset= 同构，
 *    前端可复用虚拟滚动行骨架 + 按需拉页模型（搜索结果不再固定 100 条截断）。
 *  - months：匹配集的月份分组（与 /api/dates 同构：ym/label/count/offset/thumbId），
 *    用于搜索结果的照片墙骨架（月份头行 + 行数/高度精确预计算 + 日期跳转）。
 *  - total：真实匹配总数（COUNT *），前端「共 N 项」与滚动条长度数据源。
 *
 * 设计要点（沿用）：
 *  - 索引：assets_fts 是 trigram 分词器虚拟表（见 db/schema.ts），
 *    支持任意 3+ 字符子串命中（对标 iCloud 搜索框的"随便输一段就出结果"）。
 *  - 大小写：索引存小写文件名，查询也转小写 → 不区分大小写。
 *  - 清洗：FTS5 查询语法特殊字符（" * : ^ ( ) 与 AND/OR/NOT/NEAR）会破坏 MATCH；
 *    且日期里的 "-" 会被解析器误读为列分隔符（实测 "2024-09" → no such column: 09）。
 *    解法：所有非字母数字字符统一转空格，再丢弃 <3 字符的短 token
 *    （trigram 最小 3 字符，短 token 无法匹配反而会干扰）。
 *    "2024-09" → "2024"（宽匹配该年）；"202409" → 命中 date_compact 列。
 *  - 长度：整串过滤后为空或 <3 字符 → 直接返回空（前端提示至少 3 字符）。
 */
import type { FastifyInstance } from 'fastify'
import { parseOffset } from '../utils/paging.js'
import { getDb } from '../db/index.js'
import { EMPTY_MOVED_IDS, toDtoList, type AssetRow } from '../assets/dto.js'
import { getMovedIds } from '../migrate/store.js'
import { parseSourceParam, parseTypeParam } from '../utils/path.js'
import { createLogger } from '../core/logger.js'

const log = createLogger('search')

/** FTS5 查询清洗：小写 + 标点转空格 + 丢弃 <3 字符 token */
function sanitizeQuery(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^0-9a-z\u4e00-\u9fff]+/g, ' ') // 保留中英文数字，其余（-_.: 引号括号等）一律转空格
    .split(' ')
    .filter((t) => t.length >= 3)
    .join(' ')
    .trim()
}

/**
 * 预期输入级错误判定（修复审查 F-05；收紧于 R-18）：
 * 清洗后仍有极少数畸形输入会让 FTS5 抛语法类错误——这类是「输入问题」，
 * 返回空结果而非 500；其余（DB 错误、磁盘等）是真异常，必须返回 500。
 *
 * ⚠️ R-18：原白名单里有宽泛的 `/malformed/`，把 SQLite 的
 * "database disk image is malformed"（库文件损坏）也划成了「输入问题」——
 * 正是 F-05 想消灭的「真异常伪装成没有结果」。现在只认明确由查询文本触发的消息，
 * 库损坏走 isDbCorruptError 单独判 5xx。
 */
export function isExpectedFtsInputError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  return /(fts5: syntax error|malformed match expression|unterminated string|unknown special query|no such column|parse error)/i.test(
    msg,
  )
}

/**
 * 数据库/索引文件损坏（R-18）：必须 5xx + 明确 code，前端才能提示「重建索引」。
 * 注意必须在 isExpectedFtsInputError 之前判断——损坏消息里也含 "malformed"。
 */
export function isDbCorruptError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  return /(database disk image is malformed|database corruption|file is not a database)/i.test(msg)
}

export async function registerSearchRoutes(app: FastifyInstance): Promise<void> {
  const db = getDb()

  app.get('/api/search', async (req, reply) => {
    const {
      q,
      limit: limitRaw,
      offset: offsetRaw,
      source: sourceRaw,
      type: typeRaw,
    } = req.query as {
      q?: string
      limit?: string
      offset?: string
      source?: string
      type?: string
    }
    // 单页上限 500（虚拟滚动按页拉取，匹配集可达数千条；500 页足够大也不会撑爆响应）
    const limit = limitRaw === undefined ? 200 : Number(limitRaw)
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
      return reply.code(400).send({ error: 'limit must be an integer between 1 and 500' })
    }
    const { source, error: sourceError } = parseSourceParam(sourceRaw)
    if (sourceError) return reply.code(400).send({ error: sourceError })
    const { type, error: typeError } = parseTypeParam(typeRaw)
    if (typeError) return reply.code(400).send({ error: typeError })
    // 与 /api/assets 共用 parseOffset（R-23）：非有限值归 0、负数归 0、上限 1e6
    const offset = parseOffset(offsetRaw)
    const query = sanitizeQuery(q ?? '')

    // trigram 最小 3 字符；不足时无法走索引，直接返回空（不降级为 LIKE 全扫）
    if (query.length < 3) {
      return reply.send({ query: q ?? '', total: 0, months: [], items: [], offset })
    }

    // ⚠️ FTS5 trigram 精确性兜底（实测修复）：
    // trigram 分词把查询词切成 3 字符片段，默认匹配是「片段 AND」——只要求所有片段
    // 都出现在文档里，不要求它们连成完整查询词（"2023" → "202"+"023"，等于
    // `"202" AND "023"`）。于是 2018-12-07T12:02:39 这类紧凑时间 20181207T120239
    // 碰巧同时含 "202"(T1202) 与 "023"(0239) 就被误命中。
    // 解法：FTS 负责粗筛（走索引、毫秒级超集），再对每个 token 做「连续子串」精筛
    // （instr，大小写不敏感；文件名小写 / 原始 ISO / 紧凑时间去 - 三列任一命中）。
    // 实测：搜 "2023" 过滤后 2131 → 2126 = 库中 2023 年资产数，误匹配归零，耗时 1ms。
    const tokens = query.split(' ')
    const exactConds = tokens
      .map(
        () =>
          `(instr(lower(a.filename), ?) > 0
             OR instr(a.taken_at_local, ?) > 0
             OR instr(replace(a.taken_at_local, '-', ''), ?) > 0)`,
      )
      .join(' AND ')
    // 每个 token 依次传 3 个参数（文件名 / ISO 时间 / 紧凑时间）
    const exactArgs: string[] = []
    for (const t of tokens) exactArgs.push(t, t, t)
    // 来源 / 类型筛选：照片墙上筛选后进搜索，结果集必须沿用同一口径，
    // 否则「只看 iCloud + 只看实况」的墙里能搜出导入的普通照片。
    // 与照片墙一样是 AND 关系，都只拼等值条件。
    const filterConds: string[] = []
    const filterArgs: string[] = []
    if (source) {
      filterConds.push('a.source = ?')
      filterArgs.push(source)
    }
    if (type) {
      filterConds.push('a.type = ?')
      filterArgs.push(type)
    }
    // 与照片墙同口径：已确认的重复项不进搜索结果（否则同一张照片能搜出两条）
    filterConds.push('a.dup_of IS NULL')
    const sourceCond = filterConds.map((c) => ` AND ${c}`).join('')
    const sourceArgs = filterArgs

    // MATCH 子串匹配全部分词列（search_text / date_local / date_compact 任一命中即可），join 回资产表取真实数据。
    // try/catch 兜底（审查 P2-B6）：清洗后仍有极少数输入会让 FTS5 抛语法错误
    // （如超长输入/畸形 token 组合），此时返回空结果而非 500。
    let total = 0
    let months: {
      ym: string
      label: string
      count: number
      offset: number
      thumbId: number | null
      thumbRev: number
    }[] = []
    let rows: AssetRow[] = []
    try {
      // 性能优化（审查）：total/months 只在首屏（offset=0）计算——
      // 滚动分页拉取时无需重算全匹配集的 COUNT + 窗口函数分组，节省每页一次聚合成本。
      // 前端 search store 只在首屏（p===0）覆盖 totalCount，months 仅非空覆盖，故后续页
      // 返回 total:0 / months:[] 不会污染前端骨架数据。
      if (offset === 0) {
        // ① 真实匹配总数（前端「共 N 项」+ 滚动条长度数据源）
        const row = db
          .prepare(
            `SELECT COUNT(*) AS total FROM assets_fts f
             JOIN assets a ON a.id = f.rowid
             WHERE assets_fts MATCH ? AND ${exactConds}${sourceCond}`,
          )
          .get(query, ...exactArgs, ...sourceArgs) as { total: number }
        total = row.total

        // ② 匹配集月份分组（与 /api/dates 同构：窗口函数取每月最新资产做代表缩略图）
        const groups = db
          .prepare(
            `SELECT ym, COUNT(*) AS cnt,
                    MAX(CASE WHEN rn = 1 THEN id END) AS thumb_id,
                    MAX(CASE WHEN rn = 1 THEN file_mtime END) AS thumb_rev
             FROM (
               SELECT substr(a.taken_at_local, 1, 7) AS ym, a.id, a.file_mtime,
                      ROW_NUMBER() OVER (
                        PARTITION BY substr(a.taken_at_local, 1, 7)
                        ORDER BY a.taken_at_utc DESC, a.id DESC
                      ) AS rn
               FROM assets_fts f
               JOIN assets a ON a.id = f.rowid
               WHERE assets_fts MATCH ? AND ${exactConds}${sourceCond}
             )
             GROUP BY ym ORDER BY ym DESC`,
          )
          .all(query, ...exactArgs, ...sourceArgs) as {
          ym: string
          cnt: number
          thumb_id: number | null
          thumb_rev: number | null
        }[]

        let acc = 0
        months = groups.map((g) => {
          const item = {
            ym: g.ym,
            label: `${Number(g.ym.slice(0, 4))}年${Number(g.ym.slice(5))}月`,
            count: g.cnt,
            offset: acc,
            thumbId: g.thumb_id,
            thumbRev: g.thumb_rev ?? 0, // 与 /api/dates 同构：月份小图缓存版本（覆盖后联动 URL）
          }
          acc += g.cnt
          return item
        })
      }

      // ③ 当前页（匹配流倒序切片；LIMIT/OFFSET 均为整数参数，无注入面）
      rows = db
        .prepare(
          `SELECT a.* FROM assets_fts f
           JOIN assets a ON a.id = f.rowid
           WHERE assets_fts MATCH ? AND ${exactConds}${sourceCond}
           ORDER BY a.taken_at_utc DESC, a.id DESC
           LIMIT ? OFFSET ?`,
        )
        .all(query, ...exactArgs, ...sourceArgs, limit, offset) as AssetRow[]
    } catch (err) {
      // 修复审查 F-05：分类处理——预期输入级错误返回空结果（console.warn），
      // 真异常返回 500（console.error），不再把所有错误都伪装成「没有结果」。
      // R-18：库文件损坏要单独识别（顺序在输入级判断之前），给前端可操作的 code
      if (isDbCorruptError(err)) {
        log.error(`[search] 数据库/索引损坏，返回 500: ${query}`, err)
        return reply.code(500).send({
          error: 'index corrupt',
          code: 'DB_CORRUPT',
          message: '搜索索引已损坏，请重建索引后再试',
        })
      }
      if (isExpectedFtsInputError(err)) {
        log.warn(`[search] FTS 输入级查询失败，返回空: ${query}`, (err as Error).message)
      } else {
        log.error(`[search] 搜索真异常，返回 500: ${query}`, err)
        return reply.code(500).send({ error: 'search failed', message: (err as Error).message })
      }
    }

    // 迁移台账只在结果含 import 行时读取，由路由层取一次后交给纯 DTO 组装
    const movedIds = rows.some((r) => r.source === 'import') ? getMovedIds() : EMPTY_MOVED_IDS
    return reply.send({ query: q ?? '', total, months, items: toDtoList(rows, movedIds), offset })
  })
}
