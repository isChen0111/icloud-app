/**
 * 库内资产计数（阶段 3-7 从 routes/libraries.ts 抽出）
 *
 * 库列表要显示「iCloud N / 导入 M / 视频 K」，要为每个库各开一次只读连接去数；
 * 库多时每 5 秒轮询都重算太贵，所以按 token 缓存。
 *
 * 抽出来的另一个原因：这套计数与「当前激活库」无关（显式传 dbPath），
 * 留在路由文件里会让人误以为它读全局状态。
 */
import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import { importState, importStateOf } from '../import/state.js'
import { scanProgress, scanProgressOf } from '../scanner/state.js'
import { readDataVersionByPath } from '../db/dataVersion.js'
import { createLogger } from '../core/logger.js'

const log = createLogger('libraries')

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
 *
 * 2026-12-14：导出了（原先私有）。删库前的「导入照片会永久丢失」判定要实时数一遍，
 * **不能读缓存**——缓存 key 带扫描轮次，删库这一刻的扫描可能还没落账，
 * 用缓存里的旧数会把「有导入照片」误判成「没有」，那正是最不该错的地方。
 */
export function countAssets(dbPath: string): LibraryCounts {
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
      // 已确认的重复项不计入（3.5-15）：库卡片上的数字要和照片墙里看到的对得上。
      // 用「列存在才过滤」而不是硬写：这个函数会读**任意版本**的 library.db（含尚未迁移的）
      const dupFilter = columns.has('dup_of') ? 'WHERE dup_of IS NULL ' : ''
      const rows = db
        .prepare(`SELECT ${srcExpr} AS src, type, COUNT(*) AS c FROM assets ${dupFilter}GROUP BY src, type`)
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

/**
 * 构造缓存 token：把「会影响资产数」的信号拼进来，任一变化即视为新 key。
 *
 * 传 `libraryId` 时直接读该库自己的状态，不依赖请求作用域——库列表与管理台
 * 会一次展示多个库，不能在无作用域或别的库作用域里读代理状态。
 * 传 `dbPath` 时把持久化 dataVersion 也带上：只有资产数据真实变化（含无变化扫描之外
 * 的删除/重复标记/迁移）才会换 token；普通检查扫描不会让计数缓存白失效。
 * 不传 `libraryId` 时保留「当前请求作用域」语义（单测便利）；无作用域会抛 LIBRARY_SCOPE_MISSING。
 */
export function countCacheToken(libraryId?: number | null, dbPath?: string): string {
  const scan = libraryId != null ? scanProgressOf(libraryId) : scanProgress
  const imp = libraryId != null ? importStateOf(libraryId) : importState
  const dataVersion = dbPath ? readDataVersionByPath(dbPath) : null
  return `${scan.status}:${imp.status}${dataVersion === null ? '' : `:${dataVersion}`}`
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
