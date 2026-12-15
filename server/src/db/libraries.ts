/**
 * 照片库注册表（应用级 meta.db，多库共享一份）
 *
 * 设计要点（对应架构文档 §3.2 单活跃库模型）：
 * 1. 每个照片库独立一组路径：library_root（icloudpd 下载目标，文件夹结构 %Y/%m/%d 锁定）、
 *    cache_dir（缩略图/视频封面/该库 DB，路径 = 数据根/cache/lib<id>/）、cookie_dir（icloudpd 会话）。
 * 2. 目录与库名解耦：库名只是显示别名（meta.db），目录用稳定标识 lib<id>，
 *    照片统一放 <数据根>/PhotoLib/lib<id>，缓存统一放 <数据根>/cache/lib<id>（未配置数据根时就是项目根内）。
 * 3. 单活跃库：active 标记，一次只有一个库处于激活；切换 = 停旧任务 → 关旧 DB → 覆写全局
 *    config 指向新库 → 重扫（详见 context.ts / routes）。
 * 4. P0 启动流程：无库时不隐式建库，前端走首次引导（新建库 → 链接 iCloud → 拉取）。
 */
import Database from 'better-sqlite3'
import fs from 'node:fs'
import path from 'node:path'
import { config } from '../config.js'
import { dataRoot } from '../core/dataRoot.js'
import { DETAIL_CACHE_DAYS_DEFAULT, initializeMetaDb } from './metaMigrations.js'
import { createLogger } from '../core/logger.js'

const log = createLogger('libraries')

export { DETAIL_CACHE_DAYS_DEFAULT }

export interface LibraryRow {
  id: number
  name: string
  library_root: string
  cache_dir: string
  cookie_dir: string
  account: string | null
  auth_status: 'none' | 'authed' | 'expired'
  last_sync_at: string | null
  created_at: string
  active: number
  /** 增量同步：连续 N 个文件本地已存在则停（默认 20） */
  until_found: number
  /** 下载限量：只处理最近 N 张（0=全量不限，默认 0） */
  recent_limit: number
  /** 详情大图缓存保留期（天）：超过 N 天没打开过就淘汰；0 = 永不自动清理 */
  detail_cache_days: number
  /**
   * 归属用户（阶段 3.5-A；2026-12-14 起 NOT NULL）。
   *
   * **这是可见性的唯一事实源**：能看到某个库 ⇔ `owner_user_id` 是你。
   * 原来的 `library_members` 多对多投影已随 v5 迁移删表——它从来没有写入入口，
   * 是「设计上留了一手、实际一天没用过」的结构（真实库 3 行全是 owner 行）。
   * 也就没有「无主库等认领」这条路了：建库必须带主人，缺身份直接 401。
   */
  owner_user_id: number
}

/**
 * Windows 路径非法字符。
 *
 * 注意：库名**不参与**目录命名——目录一律是 `lib<id>`（见 createLibrary），库名只是别名。
 * 这里仍然校验非法字符，是因为库名会出现在前端展示与导出文件名等文本位置，
 * 顺带把明显不合法的名字挡在入口。不带 g 标志：.test() 无状态（审查 P3c）
 */
const INVALID_DIR_CHARS = /[\\/:*?"<>|]/

/** 库名校验：非空、≤32 字符、唯一、不含路径非法字符 */
export function validateLibraryName(name: string): string | null {
  const trimmed = name.trim()
  if (!trimmed) return '库名不能为空'
  if (trimmed.length > 32) return '库名不能超过 32 个字符'
  if (INVALID_DIR_CHARS.test(trimmed)) return '库名不能包含 \\ / : * ? " < > | 字符'
  return null
}

let _meta: Database.Database | null = null

/**
 * 真实注册表路径。**测试禁止打开它**（见 assertNotRealRegistryInTest）。
 *
 * 为什么需要这条守卫（2026-12-13 实测踩到）：`db/libraries.test.ts` 里有一句注释
 * 「本文件此前没有碰过 getMetaDb」，然后在用例里改了 `config.metaDbPath` 就直接开库。
 * 这个假设一旦被前面某个用例破坏，`_meta` 里缓存的就是**真实的** meta.db——
 * 于是测试会往用户的库注册表里插行、跑迁移（实测：v2 迁移在全量测试期间被真实库执行了，
 * 时间戳比启动早 7 分钟）。这类污染极难发现：测试全绿，用户下次启动却看到陌生的库。
 *
 * 守卫只在测试进程（node --test 会设 NODE_TEST_CONTEXT）里生效，生产路径零开销。
 */
const REAL_META_PATH = path.join(dataRoot.cacheDir, 'meta.db')

function assertNotRealRegistryInTest(): void {
  if (!process.env.NODE_TEST_CONTEXT) return
  if (path.resolve(config.metaDbPath) !== path.resolve(REAL_META_PATH)) return
  throw new Error(
    '测试不得打开真实的 meta.db：请先把 config.metaDbPath 指向临时目录并调用 closeMetaDb()，' +
      '否则会污染用户的库注册表（阶段 3.5-A 实测踩过）',
  )
}

/**
 * 关闭注册表连接。生产路径上不需要（进程活着就一直用），
 * 存在的理由是测试：getMetaDb 是「按 config.metaDbPath 懒加载 + 模块级缓存」的单例，
 * 要在一个测试文件里换路径重开、或想让 Windows 能删掉临时目录，就得有显式关闭入口。
 */
export function closeMetaDb(): void {
  if (_meta) {
    try {
      _meta.close()
    } catch {
      // 已关闭等场景忽略
    }
    _meta = null
  }
}

/** 获取库注册表 DB（首次调用自动建库 + 建表 + 跑迁移） */
export function getMetaDb(): Database.Database {
  if (_meta) return _meta
  assertNotRealRegistryInTest()
  fs.mkdirSync(path.dirname(config.metaDbPath), { recursive: true })
  const db = new Database(config.metaDbPath)
  db.pragma('journal_mode = WAL')
  db.pragma('synchronous = NORMAL')
  // 建表与补列全部在一条版本化迁移里（db/metaMigrations.ts），这里不再内联 DDL
  initializeMetaDb(db)
  _meta = db
  return db
}

/** 行 → 对象映射（DB 返回 snake_case，这里转成接口形态） */
function toRow(row: Record<string, unknown>): LibraryRow {
  return {
    id: row.id as number,
    name: row.name as string,
    library_root: row.library_root as string,
    cache_dir: row.cache_dir as string,
    cookie_dir: row.cookie_dir as string,
    account: (row.account as string | null) ?? null,
    auth_status: (row.auth_status as LibraryRow['auth_status']) ?? 'none',
    last_sync_at: (row.last_sync_at as string | null) ?? null,
    created_at: row.created_at as string,
    active: row.active as number,
    until_found: (row.until_found as number) ?? 20,
    recent_limit: (row.recent_limit as number) ?? 0,
    detail_cache_days: (row.detail_cache_days as number) ?? DETAIL_CACHE_DAYS_DEFAULT,
    owner_user_id: row.owner_user_id as number,
  }
}

/**
 * 预建目录（recursive，幂等）。返回创建失败的目录路径列表，空数组表示全部成功。
 *
 * 抽成独立函数的原因：`createLibrary` 依赖真实的项目根与 meta.db，单测里直接跑会污染
 * 用户自己的 PhotoLib 目录；而「建库时把三层目录真的建出来」这个行为本身值得覆盖，
 * 因此把目录创建单独抽出来，用临时目录测试。
 */
export function ensureDirs(dirs: string[]): string[] {
  const failed: string[] = []
  for (const dir of dirs) {
    try {
      fs.mkdirSync(dir, { recursive: true })
    } catch {
      failed.push(dir)
    }
  }
  return failed
}

/**
 * 库内「icloudpd 下载」子目录。
 *
 * 方案 B 隔离设计（2026-10-30）：library_root 下分 icloud/ 与 import/ 两块。
 * icloudpd 的 --directory 指向这里、增量对比（--until-found 判断「本地已存在」）
 * 只看这个子目录，与 import/ 里的用户导入照片物理隔离，避免同名文件互相误判。
 */
export function libraryIcloudDir(libraryRoot: string): string {
  return path.join(libraryRoot, 'icloud')
}

/**
 * 库内「导入本地目录」子目录。
 *
 * 用户自己维护的、结构多样的照片目录，经「导入本地目录」功能按 YYYY/MM/DD
 * 迁移到这里。与 icloud/ 分目录隔离，但 scanner 递归整个 library_root 统一浏览，
 * file_path 相对库根天然带 import/ 前缀，入库唯一键不会与 icloud/ 冲突。
 */
export function libraryImportDir(libraryRoot: string): string {
  return path.join(libraryRoot, 'import')
}

/**
 * 该库名在该用户名下是否已被占用（阶段 3.5-A：库名从「全局唯一」改为「每用户唯一」）。
 *
 * 这里显式查一遍而不是等数据库报 `UNIQUE(owner_user_id, name)`：两者都要，
 * 分工不同——这条负责给用户一句「库名已存在」，唯一索引负责兜住并发下的漏网。
 * 不能只靠索引的文案：SQLite 的约束错误串对用户没有信息量。
 *
 * 不用 `listLibraries()` 过滤，而是直接查库：调用点在建库前，不必把整张表读出来。
 */
export function findLibraryByName(
  name: string,
  ownerUserId: number,
): { id: number; name: string } | undefined {
  const row = getMetaDb()
    .prepare(`SELECT id, name FROM libraries WHERE owner_user_id = ? AND name = ? LIMIT 1`)
    .get(ownerUserId, name.trim()) as { id: number; name: string } | undefined
  return row
}

/**
 * 建库（首次引导流程用）。目录自动派生，不开放手填。
 *
 * 目录规则（多库分离设计）：
 *   照片根  = <数据根>/PhotoLib/lib<id>       —— 库名只是显示别名，不参与路径；
 *   缓存    = <数据根>/cache/lib<id>           —— library.db / stats.json / thumbs / cookies 都在这；
 *   注册表  = <数据根>/cache/meta.db           —— 所有库共享（放 cache 根，不随库切换）。
 * 先 INSERT 拿到自增 id，再回填目录路径。
 *
 * @param ownerUserId 归属用户，必填。`owner_user_id` 是 NOT NULL（meta.db v5），
 *                    「先建个无主库、下次启动再认领」那条路已经没有了——缺身份在路由层就该 401。
 */
export function createLibrary(name: string, ownerUserId: number): LibraryRow {
  const meta = getMetaDb()
  const trimmed = name.trim()
  const now = new Date().toISOString()
  // 单活跃库：仅当当前没有任何激活库（首次建库）时才激活新库；
  // 已有激活库时新建库不激活——创建完不自动切换主页面/下拉/设置中心的当前库
  const existingActive = meta.prepare(`SELECT id FROM libraries WHERE active = 1`).get() as
    { id: number } | undefined
  const active = existingActive ? 0 : 1

  // P2-1：INSERT（占位路径）+ 回填路径 + 清其他 active 用同一事务包裹。
  // 否则进程在两步之间崩溃会留下 library_root='' 的半成品库（服务能起但一张图没有）。
  //
  // 2026-12-14：这里原先还会往 `library_members` 写一行 owner 投影（「成对写」）。
  // 那张表已随 v5 迁移删除，而这段写入被漏了下来——后果是**新建库直接 500**
  // （no such table），且没有任何测试覆盖到：建库的唯一测试走的是非法参数 400。
  // 现在可见性只有 `owner_user_id` 一个事实源，这一行写完就够，不需要第二处。
  const writeReg = meta.transaction(
    (): { id: number; photosRoot: string; cacheDir: string; cookieDir: string } => {
      const info = meta
        .prepare(
          `INSERT INTO libraries (name, library_root, cache_dir, cookie_dir, created_at, active, owner_user_id)
         VALUES (?, '', '', '', ?, ?, ?)`,
        )
        .run(trimmed, now, active, ownerUserId)
      const id = info.lastInsertRowid as number
      // 照片根：<数据根>/PhotoLib/lib<id>
      const photosRoot = path.join(dataRoot.photoLibDir, `lib${id}`)
      const cacheDir = path.join(path.dirname(config.metaDbPath), `lib${id}`)
      const cookieDir = path.join(cacheDir, 'cookies')
      meta
        .prepare(`UPDATE libraries SET library_root = ?, cache_dir = ?, cookie_dir = ? WHERE id = ?`)
        .run(photosRoot, cacheDir, cookieDir, id)
      // 激活新库时（首次建库）清掉其他库的 active 标记
      if (active === 1) {
        meta.prepare(`UPDATE libraries SET active = 0 WHERE id <> ?`).run(id)
      }
      return { id, photosRoot, cacheDir, cookieDir }
    },
  )
  const { id, photosRoot, cacheDir, cookieDir } = writeReg()

  // 建库即建目录（2026-10-28 三层 → 2026-10-30 加 icloud/import 两子目录）：
  // 照片根 + 其下 icloud/、import/ + 缓存 + cookies。
  // 动机：设置中心直接展示这些路径，而原先只有 icloudpd 首次下载（照片根）和认证成功（cookies）
  // 才会创建它们，用户刚建完库去看设置，目录全都不存在，容易被当成建库失败。
  // 失败不阻断建库：这些只是「存放位置」，同步/认证时 icloudpd 会自行创建，
  // 预建仅为了可见性与可预期，因此只记日志不抛错（也不回滚注册记录）。
  const failedDirs = ensureDirs([
    photosRoot,
    libraryIcloudDir(photosRoot),
    libraryImportDir(photosRoot),
    cacheDir,
    cookieDir,
  ])
  for (const dir of failedDirs) {
    log.warn(`[libraries] 预建目录失败 ${dir}（不影响建库，同步时会再次尝试创建）`)
  }
  return getLibraryById(id)!
}

export function listLibraries(): LibraryRow[] {
  const rows = getMetaDb().prepare(`SELECT * FROM libraries ORDER BY id ASC`).all() as Record<
    string,
    unknown
  >[]
  return rows.map(toRow)
}

/**
 * 某用户拥有的库 id。
 *
 * 替代原来的 `library_members` 查询：**可见性就是归属**，不再有第二套事实源。
 * 超管也走这条——他自己的库照常返回；别人的库要经 `/api/users` 的管理视图看，
 * 不混进「我的照片库」（管理权与浏览权分开，见 docs/archive/用户与权限模型-方案-2026-12-14.md）。
 */
export function listLibraryIdsOf(userId: number): number[] {
  const rows = getMetaDb()
    .prepare(`SELECT id FROM libraries WHERE owner_user_id = ? ORDER BY id ASC`)
    .all(userId) as { id: number }[]
  return rows.map((r) => r.id)
}

export function getLibraryById(id: number): LibraryRow | null {
  const row = getMetaDb().prepare(`SELECT * FROM libraries WHERE id = ?`).get(id) as
    Record<string, unknown> | undefined
  return row ? toRow(row) : null
}

export function getActiveLibrary(): LibraryRow | null {
  const row = getMetaDb().prepare(`SELECT * FROM libraries WHERE active = 1`).get() as
    Record<string, unknown> | undefined
  return row ? toRow(row) : null
}

/** 切换激活库（单活跃库模型） */
export function setActiveLibrary(id: number): LibraryRow {
  const meta = getMetaDb()
  // P2-1：两条 UPDATE 用事务，进程崩溃/中途失败不会留下「无激活库」的半状态
  meta.transaction(() => {
    meta.prepare(`UPDATE libraries SET active = 0`).run()
    meta.prepare(`UPDATE libraries SET active = 1 WHERE id = ?`).run(id)
  })()
  return getLibraryById(id)!
}

/**
 * 启动时取激活库（不再自动注册默认库）。
 * 无库 → 返回 null：后端正常监听，前端进入首次引导（新建库 → 链接 iCloud → 拉取），
 * 与 P0 多库分离设计一致（从 0 开始建库，不隐式创建「我的相册」）。
 */
export function ensureDefaultLibrary(): LibraryRow | null {
  return getActiveLibrary()
}

/** 认证状态更新（认证成功 / 过期标记） */
/**
 * 同一个 Apple ID 绑到了第二个库（D-3）。
 *
 * 为什么必须禁止而不是只提示：两个库指向的是**同一个云端资产**。库 A 删掉云端原片后，
 * 库 B 的 `icloud/` 副本就变成「云端已不存在、本地还在」；下次在库 B 跑对齐检查，
 * 它会出现在「可清理」里，用户一确认，B 的那份也没了。多用户下这条更硬：
 * 两个用户各绑同账号，损失会落在别人身上，连「他自己知道」这个前提都没有。
 */
export class AccountTakenError extends Error {
  constructor(readonly libraryName: string) {
    super(`该 Apple ID 已绑定到库「${libraryName}」`)
    this.name = 'AccountTakenError'
  }
}

/**
 * 按账号找库，排除自身。**全库范围、不看 owner** —— 这正是 D-3 的口径。
 * 用 `lower()` 比较：Apple ID 是邮箱，大小写不敏感，`a@x.com` 与 `A@X.com` 是同一个账号。
 * 表里最多几十行，用不上索引。
 */
export function findLibraryByAccount(
  account: string,
  excludeId = 0,
): { id: number; name: string } | undefined {
  return getMetaDb()
    .prepare(`SELECT id, name FROM libraries WHERE id <> ? AND lower(account) = lower(?) LIMIT 1`)
    .get(excludeId, account) as { id: number; name: string } | undefined
}

export function updateLibraryAuth(
  id: number,
  patch: { account?: string; auth_status?: LibraryRow['auth_status'] },
): void {
  const sets: string[] = []
  const vals: unknown[] = []
  if (patch.account !== undefined) {
    // 兜底守卫：路由层已提前拦（为了不起 icloudpd 进程），这里再判一次，
    // 防止将来新增的写入方绕过路由直接调 db。
    const taken = findLibraryByAccount(patch.account, id)
    if (taken) throw new AccountTakenError(taken.name)
    sets.push('account = ?')
    vals.push(patch.account)
  }
  if (patch.auth_status !== undefined) {
    sets.push('auth_status = ?')
    vals.push(patch.auth_status)
  }
  if (sets.length === 0) return
  vals.push(id)
  getMetaDb()
    .prepare(`UPDATE libraries SET ${sets.join(', ')} WHERE id = ?`)
    .run(...vals)
}

/** 记录最近同步时间 */
export function touchLibrarySync(id: number): void {
  getMetaDb().prepare(`UPDATE libraries SET last_sync_at = ? WHERE id = ?`).run(new Date().toISOString(), id)
}

/** 更新同步参数（until_found / recent_limit） */
export function updateLibraryConfig(
  id: number,
  patch: { untilFound?: number; recentLimit?: number; detailCacheDays?: number },
): void {
  const sets: string[] = []
  const vals: unknown[] = []
  if (patch.untilFound !== undefined) {
    sets.push('until_found = ?')
    vals.push(Math.max(1, Math.floor(patch.untilFound)))
  }
  if (patch.recentLimit !== undefined) {
    sets.push('recent_limit = ?')
    vals.push(Math.max(0, Math.floor(patch.recentLimit)))
  }
  if (patch.detailCacheDays !== undefined) {
    sets.push('detail_cache_days = ?')
    // 0 有意义（永不自动清理），只挡负数与非数字
    const days = Math.floor(patch.detailCacheDays)
    vals.push(Number.isFinite(days) && days >= 0 ? days : DETAIL_CACHE_DAYS_DEFAULT)
  }
  if (sets.length === 0) return
  vals.push(id)
  getMetaDb()
    .prepare(`UPDATE libraries SET ${sets.join(', ')} WHERE id = ?`)
    .run(...vals)
}

/**
 * 当前激活库的详情缓存保留期（天）。
 *
 * 定时器与清理接口都走它：每轮实时读，切库后自然作用于新库，不需要重排定时器。
 * 读不到激活库（未建库 / 启动早期）时回落到环境变量默认值。
 */
export function activeDetailCacheDays(): number {
  try {
    const row = getMetaDb()
      .prepare(`SELECT detail_cache_days FROM libraries WHERE active = 1 LIMIT 1`)
      .get() as { detail_cache_days: number } | undefined
    if (row && Number.isFinite(row.detail_cache_days) && row.detail_cache_days >= 0) {
      return Math.floor(row.detail_cache_days)
    }
  } catch {
    // meta.db 还没就绪：用默认值
  }
  return DETAIL_CACHE_DAYS_DEFAULT
}

/** 删除库（仅移除注册；不删照片文件。删除前确保切到其他库） */
export function deleteLibrary(id: number): void {
  getMetaDb().prepare(`DELETE FROM libraries WHERE id = ?`).run(id)
}

/**
 * 把一批库的归属改到另一个用户名下（S4：删账号前的「一键转库」）。
 *
 * 一个事务里做完的原因：这个函数只在「转完就要删账号」的路径上被调用，
 * 中途失败会留下「一半库归了别人、一半还挂在待删账号上」的状态——
 * 那个账号随后被删掉，剩下一半库就成了没人能看见的孤儿（owner_user_id 指向不存在的行）。
 *
 * **不动磁盘**：库目录、缓存、cookie 全按 `lib<id>` 命名，与归属人无关，
 * 转移只是改一行 `owner_user_id`。所以这条路径比「代删 + 重建」安全得多——
 * 照片一个字节都不会移动。
 *
 * 撞名的处理（唯一索引是 `(owner_user_id, name)`）：同一批里若有库名在接受方名下已存在，
 * 直接抛错让调用方回 409，而不是自动改名。自动改名会让用户下次看到一个
 * 名字被悄悄改过的库（「家庭照片 → 家庭照片 (2)」），而这条路径本来就该由人决定。
 */
export function transferLibraries(ids: number[], toUserId: number): number {
  if (ids.length === 0) return 0
  const db = getMetaDb()
  return db.transaction(() => {
    const stmt = db.prepare(`UPDATE libraries SET owner_user_id = ? WHERE id = ?`)
    let changed = 0
    for (const id of ids) changed += stmt.run(toUserId, id).changes
    return changed
  })()
}

/** 某用户名下的库（转移归属时用来算「要转哪些」） */
export function listLibrariesOf(userId: number): LibraryRow[] {
  return listLibraries().filter((l) => l.owner_user_id === userId)
}
