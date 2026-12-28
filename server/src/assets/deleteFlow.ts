/**
 * 删除资产的流程（阶段 3-7 从 routes/assets.ts 抽出）
 *
 * 这条流程是「云端 + 本机」两条腿一起走的，任何一条腿出问题都必须能说清
 * 到底删了什么、什么没删。所以它不写在路由里：
 *   - 路由只负责守卫、参数、锁；
 *   - 流程本身可被单测直接调用（注入 db 与库路径），不必起 HTTP。
 *
 * 两条不变量（都踩过坑）：
 *   ① 云端没删成的条目，DB 行必须留下（否则文件还在、记录没了，下次扫描复活）；
 *   ② 本机 unlink 失败的条目，DB 行同样必须留下（R-15）。
 * 判定集中在 `selectDeletable`，见 assets/fileOps.ts。
 */
import path from 'node:path'
import { getDb } from '../db/index.js'
import type { LibraryPaths } from '../core/libraryRuntime.js'
import { deleteLibraryAsset, markLibrarySelfUnlinks } from '../scanner/facade.js'
import { removeCloudCopies, type RemovalAsset, type RemovalOutcome } from './cloudRemoval.js'
import { selectDeletable, unlinkAssetFiles } from './fileOps.js'
import { createLogger } from '../core/logger.js'

const log = createLogger('delete')

/**
 * 删除互斥：同一时刻只允许一个删除在跑。
 *
 * `assertIdle` 只管「扫描 / 同步 / 云端对齐 / 迁移 / 导入」，管不到删除自己。
 * 两个删除并发会各自构造清单、各自 spawn 一个 icloudpd，共用同一个 cookie 目录，
 * 清单与令牌互相打乱。前端虽有 `deleting` 拦截，但接口必须自己守住。
 *
 * 释放挂在路由处理函数的 try/finally 上（见 routes/assets.ts），不在每个 return 前手动解锁 ——
 * 后者迟早被新加的提前返回漏掉，一漏这个库就再也删不了照片；也不能挂在响应 close 上，
 * 用户中途刷新/关闭页面会提前解锁，后台任务却还在运行。
 */
let assetDeleteInFlight = false

export function tryBeginAssetDelete(): boolean {
  if (assetDeleteInFlight) return false
  assetDeleteInFlight = true
  return true
}

export function endAssetDelete(): void {
  assetDeleteInFlight = false
}

/** 解析请求体：ids 去重 + 只保留正整数 + 上限 1000 */
export function parseDeleteBody(body: unknown): { ids: number[]; wantCloud: boolean } {
  const b = body as { ids?: unknown; deleteCloud?: unknown } | null
  const ids = Array.isArray(b?.ids)
    ? [...new Set(b.ids.map(Number).filter((n) => Number.isInteger(n) && n > 0))].slice(0, 1000)
    : []
  return { ids, wantCloud: b?.deleteCloud === true }
}

export interface DeleteResult {
  status: number
  body: Record<string, unknown>
}

/**
 * 执行删除。
 *
 * `lib` 由调用方给快照：这个流程会跑 icloudpd（秒级到分钟级），期间若切库，
 * 后半段再去问「当前库是谁」就会拿新库的根目录去 unlink 旧库的相对路径。
 */
export async function runAssetDelete(
  lib: LibraryPaths,
  ids: number[],
  wantCloud: boolean,
): Promise<DeleteResult> {
  const db = getDb()

  // ② 查行（IN 占位符防注入）。filename / size / taken_at_local 是云端三键匹配的全部依据；
  //    file_mtime 只用于「删云端前确认本机这份没被换过」（见 media/localVerify.ts）
  const placeholders = ids.map(() => '?').join(',')
  const rows = db
    .prepare(
      `SELECT id, file_path, live_video, filename, file_size, file_mtime, taken_at_local, source
       FROM assets WHERE id IN (${placeholders})`,
    )
    .all(...ids) as {
    id: number
    file_path: string
    live_video: string | null
    filename: string
    file_size: number
    file_mtime: number | null
    taken_at_local: string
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
    dateTaken: r.taken_at_local,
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
      return {
        status: res.needAuth ? 409 : 502,
        body: { error: res.error, cloudFailed: true, outcomes: res.outcomes },
      }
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
  markLibrarySelfUnlinks(
    lib,
    rows
      .filter((r) => allowed.has(r.id))
      .flatMap((r) => [r.file_path, r.live_video].map((rel) => (rel ? path.join(lib.root, rel) : null))),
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
    // 指向这些行的重复标记由扫描删除入口自己清（见 scanner/reconcile.ts 的注释）：
    // 那是不变量不是调用点的责任，这里再写一遍只会让人以为别处可能漏。
    for (const id of existIds) deleteLibraryAsset(id)
  })
  delTx(deletable.map((r) => r.id))

  // 把本地结果回填进逐条结论，前端一次拿到两半的状态
  const unlinkFailBy = new Map<number, string>()
  for (const f of failed) if (!unlinkFailBy.has(f.id)) unlinkFailBy.set(f.id, f.code)
  const keptIds = new Set(deletable.map((r) => r.id))
  for (const o of outcomes) {
    if (o.local === 'skipped' && allowed.has(o.id)) {
      o.local = keptIds.has(o.id) ? 'deleted' : 'failed'
      if (!keptIds.has(o.id))
        o.note = `本地文件删除失败（${unlinkFailBy.get(o.id) ?? '未知错误'}），文件仍在原处`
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
  const idPreview = deletable
    .slice(0, 20)
    .map((r) => r.id)
    .join(',')
  log.info(
    `[delete] 删除 ${deletable.length}/${ids.length} 条（云端 ${cloudDeleted}，本机失败 ${failed.length}，已不存在 ${ids.length - rows.length}）` +
      (deletable.length > 0 ? ` ids=${idPreview}${deletable.length > 20 ? '…' : ''}` : ''),
  )

  return {
    status: anyFailure ? 207 : 200,
    body: {
      deleted: deletable.length,
      cloudDeleted,
      missing: ids.length - rows.length,
      unlinkFail: failed.length,
      failed,
      outcomes,
    },
  }
}
