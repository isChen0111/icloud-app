/**
 * 视频迁移：编排（预检 → 删除云端 → 搬迁本地 → 收尾扫描）
 *
 * 顺序为什么是「先删云端、再搬本地」（整套方案的核心论证）：
 *   反过来先搬再删，会打开一个窗口：文件已离开 `icloud/`、云端还在。这时任何一次增量同步
 *   都会认为「本地没有」，把它重新下载回来 —— 用户看到「迁走的视频又回来了」，还多一份。
 *   先删就没有这个窗口；搬迁失败最坏也只是文件还在原处，数据一点不丢。
 *
 * 安全链（缺一条都不执行）：
 *   ① 与同步 / 认证 / 对齐检查 / 导入 / 扫描互斥（共用 cookie 目录，且都会动同一批文件）；
 *   ② 只接受「本次预检判为可迁移」的 assetId，且必须带当前 runId；
 *   ③ 执行前重新读 DB + 重新 stat 本地文件，与预检结论不一致的一律跳过；
 *   ④ 删除清单只由服务端从 DB 生成，前端永远只传 id；
 *   ⑤ icloudpd 侧三键（名 + 大小 + 日期）唯一命中才删，多候选直接跳过；
 *   ⑥ 删除结果先落台账再搬迁 —— 磁盘上必须留有「云端已删」的证据；
 *   ⑦ 搬迁用 rename（同库根同盘，原子），DB 行原地 UPDATE 保留 id；
 *   ⑧ 收尾定向校验 + 必要时 runScan 对账；搬迁期间 watcher 保持常驻维护模式（不 stop/start）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { createLogger } from '../core/logger.js'

const log = createLogger('migrate')
import { config } from '../config.js'
import { getCurrentLibrary } from '../context.js'
import { libraryPaths, libraryPathsOf, runWithLibrary } from '../core/libraryRuntime.js'
import { taskSlots, withTaskSlot } from '../core/resources.js'
import { acquireLibraryOperation, operationConflictMessage } from '../core/libraryOperationLease.js'
import { cookieExists } from '../icloudpd/auth.js'
import { enterLibraryMaintenanceWatch, runLibraryScan, scanProgress } from '../scanner/facade.js'
import { moveFileCrossSafe } from '../core/fsOps.js'
import { getDb } from '../db/index.js'
import { verifyLocalFile } from '../media/localVerify.js'
import { loadAssetsForMigrate, markAsImported, type AssetForMigrate } from './candidates.js'
import { cancelCloudDelete, currentDeletePid, runCloudDelete } from '../icloudpd/cloudDelete.js'
import {
  buildDeleteList,
  mapSucceededToLines,
  parseDeleteLog,
  type DeleteEntry,
} from '../icloudpd/deleteList.js'
import { collectMoveFixups, getFixups, newBatchId, writeBatch } from './store.js'
import { disposeMigrateState, isMigrateCancelled, migrateState, resetMigrateState } from './state.js'
import { disposeVerdictStore, verdictStore } from './verdicts.js'
import { classifyTarget } from './target.js'
import type {
  ApplyOutcome,
  MigrateBatch,
  MigrateLedgerEntry,
  PrecheckItem,
  PrecheckReport,
  VerdictKind,
} from './types.js'

/**
 * 库切换 / 删除库时丢弃结论缓存。
 *
 * 必须清：assetId 是库内自增，A 库的 11557 在 B 库是另一条资产，
 * 留着就会出现「拿 A 库的可迁移结论去删 B 库的文件」。
 */
export function clearPrecheck(): void {
  verdictStore.clear()
}

/** 删除库时统一释放该库的迁移运行时与预检结论（公开清理入口，调用方不碰内部存储） */
export function disposeMigrateLibrary(libraryId: number): void {
  disposeMigrateState(libraryId)
  disposeVerdictStore(libraryId)
}

/** 本次运行的临时目录（清单文件 + 空探针目录），结束即删 */
function runTmpDir(cacheDir: string, runId: string): string {
  return path.join(cacheDir, 'migrate-tmp', runId)
}

function ensureReady(lib: ReturnType<typeof getCurrentLibrary>): string | null {
  if (!lib) return '当前没有指定照片库'
  if (!lib.account || lib.auth_status !== 'authed') {
    return lib.auth_status === 'expired'
      ? '该库的 iCloud 链接已过期，请重新登录后再迁移'
      : '该库尚未完成 iCloud 链接，请先在设置中心登录'
  }
  if (!cookieExists(lib.cookie_dir)) return 'cookie 文件缺失，请重新登录 iCloud 后再迁移'
  return null
}

/**
 * 本地校验：文件还在、大小没变、mtime 没变。
 * 三项任一不符都判 `local-changed` —— 说明扫描之后有东西动过它，此时删云端风险不可控。
 *
 * 判据实现搬到 `media/localVerify.ts`，与照片墙删除共用一份：两处必须用同一套规则，
 * 否则会出现「同一个文件，迁移说不能删、删除说能删」这种没法解释的分歧。
 */
function verifyLocal(a: AssetForMigrate): { kind: VerdictKind; detail?: string } {
  const v = verifyLocalFile({ absPath: a.absPath, size: a.file_size, mtime: a.file_mtime })
  return v.ok ? { kind: 'ok' } : { kind: 'local-changed', detail: v.reason }
}

/**
 * 目标路径占用判定（口径与文案见 migrate/target.ts）。
 *
 * 这里只负责 stat，判定本身是纯函数 —— 那条规则决定「一条能不能迁」，
 * 必须能在没有 DB / 没有云端的情况下断言，所以抽成了 classifyTarget。
 */
function verifyTarget(a: AssetForMigrate): { kind: VerdictKind; detail?: string } {
  let st: fs.Stats | null = null
  try {
    st = fs.statSync(a.absTarget)
  } catch {
    st = null
  }
  return classifyTarget(st ? { size: st.size, mtimeMs: st.mtimeMs } : null, a.file_size, a.file_mtime)
}

function toDeleteEntry(a: AssetForMigrate): DeleteEntry {
  return { id: a.id, filename: a.filename, size: a.file_size, dateTaken: a.taken_at_local }
}

function cleanupTmp(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true })
  } catch {
    /* 临时目录删不掉不影响主流程 */
  }
}

/* ============ 预检 ============ */

export interface PrecheckOutcome {
  ok: boolean
  status?: number
  error?: string
  report?: PrecheckReport
}

/**
 * 预检：本地校验 + 云端 dry-run。
 * 全程只读：不移动文件、不改 DB、不改云端（dry-run 只把「将删除」打印出来）。
 */
/**
 * 预检：本地复核 + 云端 dry-run，**按 assetId 增量**。
 *
 * 三条规则：
 *   ① 本地与目标占用每次调用都重算 —— 文件可能刚被改过，缓存里的 ok 不能盖过它；
 *   ② 只有「还没有新鲜 ok 结论」的 id 才真的去云端跑 dry-run（一次进程 9 秒起，不能白跑）；
 *   ③ 结论按 id 记进 verdictStore，所以取消勾选、再勾回来都不必重跑。
 */
export async function runPrecheck(ids: number[]): Promise<PrecheckOutcome> {
  const lib = getCurrentLibrary()
  const notReady = ensureReady(lib)
  if (notReady || !lib) return { ok: false, status: 409, error: notReady ?? '' }

  verdictStore.bindLibrary(lib.id)
  const startedAt = Date.now()
  const runId = newBatchId()

  const { found, missing } = loadAssetsForMigrate(ids)
  if (missing.length > 0) {
    return {
      ok: false,
      status: 400,
      error: `有 ${missing.length} 项已不在当前库的 iCloud 视频里（可能已被删除或改为导入件），请刷新列表后重试`,
    }
  }

  // —— ① 本地校验：每次重算，剪掉的直接写结论 ——
  // 补搬项直接判 ok：它的云端原片在**上一次**迁移里已经删掉了（台账 cloudDeleted=true），
  // 再跑 dry-run 只会得到「云端未找到」——那不是问题，是它本来就不该再碰云端。
  // 安全性没有让步：真正要保证的是「本地这份能安全搬进 import/」，也就是下面这两项本地校验；
  // 执行阶段 startApply / runApplyJob 仍会再复核一遍，并按台账跳过云端步骤。
  const fixups = getFixups()
  const needCloud: AssetForMigrate[] = []
  for (const a of found) {
    const local = verifyLocal(a)
    if (local.kind !== 'ok') {
      verdictStore.set(a.id, { kind: local.kind, detail: local.detail, at: startedAt, runId })
      continue
    }
    const target = verifyTarget(a)
    if (target.kind !== 'ok') {
      verdictStore.set(a.id, { kind: target.kind, detail: target.detail, at: startedAt, runId })
      continue
    }
    if (fixups.has(a.id)) {
      verdictStore.set(a.id, {
        kind: 'ok',
        detail: '云端原片已删除，只需把本地这份搬进导入目录',
        at: startedAt,
        runId,
      })
      continue
    }
    // 本地两项都过，且已有新鲜 ok 结论 → 不必再问云端
    if (verdictStore.getFresh(a.id, startedAt)?.kind === 'ok') continue
    needCloud.push(a)
  }

  // —— ② 云端只核对「没结论」的那些 ——
  const tmp = runTmpDir(lib.cache_dir, runId)
  fs.mkdirSync(tmp, { recursive: true })
  const listPath = path.join(tmp, 'delete-list.txt')
  const emptyDir = path.join(tmp, 'empty')
  fs.mkdirSync(emptyDir, { recursive: true })

  const built = buildDeleteList(needCloud.map(toDeleteEntry))
  for (const skip of built.skipped) {
    verdictStore.set(skip.id, { kind: 'local-changed', detail: skip.reason, at: Date.now(), runId })
  }
  const byId = new Map(needCloud.map((a) => [a.id, a]))
  const listEntries: DeleteEntry[] = built.ids.map((id) => toDeleteEntry(byId.get(id) as AssetForMigrate))

  let exitCode: number | null = null
  let summary: PrecheckReport['summary'] = null
  let stderrTail: string[] = []

  if (built.ids.length > 0) {
    fs.writeFileSync(listPath, built.text, 'utf8')
    migrateState.pid = currentDeletePid()
    const res = await runCloudDelete({
      account: lib.account as string,
      directory: emptyDir,
      cookieDir: lib.cookie_dir,
      listPath,
      max: built.ids.length,
      dryRun: true,
    })
    migrateState.pid = null
    exitCode = res.exitCode
    stderrTail = res.stderrTail
    if (res.timedOut) {
      cleanupTmp(tmp)
      return { ok: false, status: 504, error: '云端核对超时，请稍后重试' }
    }
    if (res.exitCode === 2) {
      cleanupTmp(tmp)
      return {
        ok: false,
        status: 502,
        error: `云端拒绝了这份删除清单：${res.stderrTail.slice(-2).join(' ').slice(0, 300) || 'icloudpd 返回 2'}`,
      }
    }
    const parsed = parseDeleteLog(res.lines)
    summary = parsed.summary
    const hit = mapSucceededToLines(built.ids, listEntries, parsed.succeeded)
    const at = Date.now()
    built.ids.forEach((id, index) => {
      const bad = parsed.byLine.get(index + 1)
      if (hit.has(id)) {
        verdictStore.set(id, { kind: 'ok', at, runId })
      } else if (bad?.kind === 'ambiguous') {
        verdictStore.set(id, {
          kind: 'cloud-ambiguous',
          detail: `云端有 ${bad.candidates ?? '多'} 个同名文件，无法确定删哪个`,
          at,
          runId,
        })
      } else if (bad?.kind === 'not-found') {
        verdictStore.set(id, {
          kind: 'cloud-missing',
          detail: '云端没有「同名 + 同大小 + 同时刻」的文件（可能已被删除或替换）',
          at,
          runId,
        })
      } else {
        // 既没成功也没被归类：不猜，按未命中处理（宁可少迁一条）
        verdictStore.set(id, {
          kind: 'cloud-missing',
          detail: bad?.message?.slice(0, 160) ?? '云端未确认（日志里没有这条的结果）',
          at,
          runId,
        })
      }
    })
  }

  cleanupTmp(tmp)

  // —— ③ 组报告：以本次请求的 ids 为准，缓存命中的也一并返回 ——
  const now = Date.now()
  const sizeOf = new Map(found.map((a) => [a.id, a.file_size]))
  const items: PrecheckItem[] = []
  let okBytes = 0
  for (const a of found) {
    const v = verdictStore.getFresh(a.id, now)
    if (!v) continue
    items.push({ id: a.id, filename: a.filename, kind: v.kind, detail: v.detail })
    if (v.kind === 'ok') okBytes += a.file_size
  }
  items.sort((x, y) => (sizeOf.get(y.id) ?? 0) - (sizeOf.get(x.id) ?? 0))

  return {
    ok: true,
    report: {
      runId,
      libraryId: lib.id,
      createdAt: new Date().toISOString(),
      items,
      okCount: items.filter((i) => i.kind === 'ok').length,
      okBytes,
      // 本次真正跑了云端核对 / 直接命中缓存：前端据此提示「只核对了新增的 N 项」
      checkedCount: built.ids.length,
      cachedCount: found.length - needCloud.length,
      exitCode,
      summary,
      stderr: stderrTail,
    },
  }
}

/**
 * 预检（带任务状态）。
 *
 * 为什么要包一层：预检要跑一次云端 dry-run（分钟级），前端要靠 /state 轮询显示「正在核对云端」，
 * 而 runPrecheck 本身是纯逻辑、不碰状态机。包在这里以后，路由层只剩参数校验。
 *
 * 预检期间 `isMigrateBusy()` 为真 → 切库/删库会被 409 挡住：这次 dry-run 用的是当前库的
 * cookie 与清单，中途换库会让结论与库对不上。
 */
export async function precheckWithState(ids: number[]): Promise<PrecheckOutcome> {
  const lib = getCurrentLibrary()
  if (!lib) return { ok: false, status: 409, error: '当前没有激活的照片库' }
  const acquired = acquireLibraryOperation(lib.id, 'migrate')
  if (!acquired.ok) {
    return { ok: false, status: 409, error: operationConflictMessage('migrate', acquired.heldBy) }
  }
  const lease = acquired.lease
  try {
    resetMigrateState()
    migrateState.status = 'running'
    migrateState.phase = 'prechecking'
    migrateState.libraryId = lib.id
    migrateState.message = '正在核对云端…'
    migrateState.startedAt = new Date().toISOString()
    migrateState.total = ids.length
    try {
      return await runPrecheck(ids)
    } finally {
      // 只有「还在预检」才收尾；若期间被 apply 接管则不要覆盖
      if (migrateState.status === 'running' && migrateState.phase === 'prechecking') {
        migrateState.status = 'idle'
        migrateState.phase = 'idle'
        migrateState.message = ''
        migrateState.done = 0
        migrateState.total = 0
        migrateState.finishedAt = new Date().toISOString()
      }
    }
  } finally {
    lease.release()
  }
}

/* ============ 执行 ============ */

/**
 * 启动执行：立即返回 batchId，实际工作在后台跑，前端轮询 /api/migrate/state。
 *
 * 不在请求里 await 的原因：100 条要跑一两分钟，反向代理与浏览器都可能先超时；
 * 而且用户要看逐条进度，本来就得轮询。
 */
export function startApply(ids: number[]): ApplyOutcome {
  const lib = getCurrentLibrary()
  const notReady = ensureReady(lib)
  if (notReady || !lib) {
    return { ok: false, status: 409, error: notReady ?? '', moved: 0, failed: [], skipped: 0, cloudOnly: 0 }
  }

  if (ids.length === 0) {
    return {
      ok: false,
      status: 400,
      error: '没有选择任何项目',
      moved: 0,
      failed: [],
      skipped: 0,
      cloudOnly: 0,
    }
  }

  // 准入条件：每个 id 都必须有**新鲜**的 ok 结论。
  // 不再要求「同一份报告的 runId」——结论按 id 缓存，用户可以先预检 2 项、再加 1 项补预检，
  // 最后一起执行。安全性由「结论来自真实 dry-run + TTL + 执行前再复核本地」共同保证。
  verdictStore.bindLibrary(lib.id)
  const stale = ids.filter((id) => verdictStore.getFresh(id)?.kind !== 'ok')
  if (stale.length > 0) {
    // 有不合格的整单拒绝：不做「部分执行」，否则用户看到的数量和实际删掉的数量对不上
    return {
      ok: false,
      status: 400,
      error: `有 ${stale.length} 项没有有效的预检结论（或已过期），请重新预检这几项`,
      moved: 0,
      failed: [],
      skipped: 0,
      cloudOnly: 0,
    }
  }

  const { found, missing } = loadAssetsForMigrate(ids)
  if (missing.length > 0) {
    return {
      ok: false,
      status: 400,
      error: `有 ${missing.length} 项已不在当前库里，请刷新后重试`,
      moved: 0,
      failed: [],
      skipped: 0,
      cloudOnly: 0,
    }
  }

  const acquired = acquireLibraryOperation(lib.id, 'migrate')
  if (!acquired.ok) {
    return {
      ok: false,
      status: 409,
      error: operationConflictMessage('migrate', acquired.heldBy),
      moved: 0,
      failed: [],
      skipped: 0,
      cloudOnly: 0,
    }
  }
  const lease = acquired.lease
  let launched = false
  try {
    const batch: MigrateBatch = {
      batchId: newBatchId(),
      libraryId: lib.id,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      ackAt: null,
      entries: [],
    }
    writeBatch(batch)

    resetMigrateState()
    migrateState.status = 'running'
    migrateState.phase = 'deleting'
    migrateState.libraryId = lib.id
    migrateState.runId = null
    migrateState.total = found.length
    migrateState.done = 0
    migrateState.startedAt = batch.startedAt
    migrateState.message =
      taskSlots.waiting > 0 || taskSlots.running >= taskSlots.limit
        ? '排队等待后台任务槽位…'
        : '正在删除云端原片…'

    // 显式绑定库作用域：异步任务在请求返回后继续运行，不能依赖请求上下文被隐式继承
    const paths = libraryPathsOf(lib)
    void withTaskSlot(() =>
      runWithLibrary(paths, async () => {
        if (isMigrateCancelled()) {
          migrateState.status = 'cancelled'
          migrateState.phase = 'idle'
          migrateState.finishedAt = new Date().toISOString()
          return
        }
        await runApplyJob(batch, found).catch((err) => {
          migrateState.status = 'error'
          migrateState.phase = 'idle'
          migrateState.message = `迁移失败：${(err as Error).message}`
          migrateState.finishedAt = new Date().toISOString()
        })
      }),
    )
      .catch((err) => {
        log.error('[migrate] 迁移后台任务异常:', err)
        if (migrateState.status === 'running') {
          migrateState.status = 'error'
          migrateState.phase = 'idle'
          migrateState.message = `迁移失败：${(err as Error).message}`
          migrateState.finishedAt = new Date().toISOString()
        }
      })
      .finally(() => lease.release())
    launched = true

    return { ok: true, batchId: batch.batchId, moved: 0, failed: [], skipped: 0, cloudOnly: 0 }
  } finally {
    if (!launched) lease.release()
  }
}

/**
 * 只补搬迁：把台账里「云端已删、本地没搬成」的条目搬进导入目录，**完全不碰云端**。
 *
 * 为什么要单独一个入口，而不是让用户重新走「选候选 → 预检 → 执行」：
 *   ① 补搬项的云端原片已经删了，预检去查必然得到 cloud-missing，用户会以为这些条出了错；
 *   ② 用户并不知道是哪几条（候选按容量降序，要在几千条里翻），也没有任何提示指路。
 *   结果是「补搬逻辑写好了，但用户走不到它」。
 *
 * 安全边界（刻意不做的事）：
 *   - 不自动触发：失败就停在那里等用户再点，避免无休止重试去撞一个有问题的文件；
 *   - 不接受前端传 id：条目一律来自服务端台账，前端只表达「要补搬」这个意图；
 *   - 仍然写进新批次：历史可追溯，且旧批次的那条保留为失败证据。
 *   - 不做全库扫描：补搬只动了本地路径，定向校验足够（与 apply 同一套理由）。
 */
export function startMoveFixups(): ApplyOutcome {
  const lib = getCurrentLibrary()
  const notReady = ensureReady(lib)
  if (notReady || !lib) {
    return { ok: false, status: 409, error: notReady ?? '', moved: 0, failed: [], skipped: 0, cloudOnly: 0 }
  }

  const fixups = getFixups()
  const ids = [...fixups.keys()]
  if (ids.length === 0) {
    return {
      ok: false,
      status: 400,
      error: '没有需要补搬的条目',
      moved: 0,
      failed: [],
      skipped: 0,
      cloudOnly: 0,
    }
  }

  // 复核一遍「这条还在不在当前库的 iCloud 视频里」：台账可能是很久以前写的，
  // 中间可能被改成了导入件、或者行已经被删。不在的就不再搬，但要如实告诉用户。
  const { found, missing } = loadAssetsForMigrate(ids)
  if (found.length === 0) {
    return {
      ok: false,
      status: 400,
      error: `台账里有 ${missing.length} 条待补搬，但它们已不在当前库里（可能被手动移走或改成了导入件）`,
      moved: 0,
      failed: [],
      skipped: missing.length,
      cloudOnly: 0,
    }
  }

  const acquired = acquireLibraryOperation(lib.id, 'migrate')
  if (!acquired.ok) {
    return {
      ok: false,
      status: 409,
      error: operationConflictMessage('migrate', acquired.heldBy),
      moved: 0,
      failed: [],
      skipped: 0,
      cloudOnly: 0,
    }
  }
  const lease = acquired.lease
  let launched = false
  try {
    const batch: MigrateBatch = {
      batchId: newBatchId(),
      libraryId: lib.id,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      ackAt: null,
      entries: [],
    }
    writeBatch(batch)

    resetMigrateState()
    migrateState.status = 'running'
    migrateState.phase = 'moving'
    migrateState.libraryId = lib.id
    migrateState.runId = null
    migrateState.total = found.length
    migrateState.done = 0
    migrateState.startedAt = batch.startedAt
    migrateState.message =
      taskSlots.waiting > 0 || taskSlots.running >= taskSlots.limit
        ? '排队等待后台任务槽位…'
        : '正在补搬（不涉及云端）…'

    const paths = libraryPathsOf(lib)
    void withTaskSlot(() =>
      runWithLibrary(paths, async () => {
        if (isMigrateCancelled()) {
          migrateState.status = 'cancelled'
          migrateState.phase = 'idle'
          migrateState.finishedAt = new Date().toISOString()
          return
        }
        await runFixupJob(batch, found).catch((err) => {
          migrateState.status = 'error'
          migrateState.phase = 'idle'
          migrateState.message = `补搬失败：${(err as Error).message}`
          migrateState.finishedAt = new Date().toISOString()
        })
      }),
    )
      .catch((err) => {
        log.error('[migrate] 补搬后台任务异常:', err)
        if (migrateState.status === 'running') {
          migrateState.status = 'error'
          migrateState.phase = 'idle'
          migrateState.message = `补搬失败：${(err as Error).message}`
          migrateState.finishedAt = new Date().toISOString()
        }
      })
      .finally(() => lease.release())
    launched = true

    return { ok: true, batchId: batch.batchId, moved: 0, failed: [], skipped: missing.length, cloudOnly: 0 }
  } finally {
    if (!launched) lease.release()
  }
}

/** 补搬的收尾（与 runApplyJob 的 ③④ 段同一套做法，但没有删除阶段） */
async function runFixupJob(batch: MigrateBatch, assets: AssetForMigrate[]): Promise<void> {
  const lib = getCurrentLibrary()
  if (!lib) throw new Error('照片库运行时已丢失')
  const fixups = getFixups()

  migrateState.phase = 'moving'
  migrateState.message = '正在搬到导入目录…'
  // 监听常驻维护模式：不 stop/start，不派发扫描；自身 rename 路径由作用域标记屏蔽，
  // 外部变更累积到退出维护模式后由 watcher 补扫（全程无监听盲窗口）
  const watchLib = libraryPaths()
  const watchScope = enterLibraryMaintenanceWatch(watchLib)
  try {
    for (const a of assets) {
      migrateState.current = a.filename
      const prev = fixups.get(a.id)
      // 台账里的 toPath 是上次算好的落点。用它而不是重算 targetPathFor：
      // 两次算之间用户可能改过文件名规则，重算会让台账记录与实际落点对不上。
      const absTarget = prev ? path.join(lib.library_root, prev.toPath) : a.absTarget
      const entry: MigrateLedgerEntry = {
        id: a.id,
        filename: a.filename,
        size: a.file_size,
        dateTaken: a.taken_at_local,
        fromPath: a.file_path.replace(/\\/g, '/'),
        toPath: path.relative(lib.library_root, absTarget).replace(/\\/g, '/'),
        cloudDeleted: true,
        status: 'pending-move',
        at: new Date().toISOString(),
      }
      batch.entries.push(entry)
      try {
        // 与 apply 一致：DB 里的相对路径以「实际落点」为准
        const relTarget = path.relative(lib.library_root, absTarget)
        watchScope.markSelfMutations([a.absPath, absTarget])
        await moveOne(a, absTarget, relTarget)
        entry.status = 'moved'
        entry.error = undefined
      } catch (err) {
        entry.status = 'failed'
        entry.error = (err as Error).message
      }
      migrateState.done++
      // 每搬完一条落盘：下次再点补搬时，已搬成的不会重来
      writeBatch(batch)
    }
  } finally {
    watchScope.exit()
  }

  // 定向校验；有问题才退回全库扫描（理由同 runApplyJob ④：全库 walk 两万级文件约 14 秒）
  const movedEntries = batch.entries.filter((e) => e.status === 'moved')
  migrateState.phase = 'scanning'
  migrateState.current = null
  migrateState.message = '正在校验搬迁结果…'
  const problems = verifyMovedEntries(movedEntries, lib.library_root)
  if (problems.length > 0) {
    log.warn(
      `[migrate] 补搬定向校验发现 ${problems.length} 处问题，退回全库扫描：`,
      problems.slice(0, 5).join('；'),
    )
    migrateState.message = '正在更新索引…'
    try {
      await runLibraryScan(libraryPathsOf(lib), 'migrate', {
        allowSkipUnchanged: false,
        reuseManifest: true,
      })
    } catch (err) {
      log.warn('[migrate] 补搬收尾扫描失败（下次增量会补上）', (err as Error).message)
    }
  }

  batch.finishedAt = new Date().toISOString()
  writeBatch(batch)

  const moved = batch.entries.filter((e) => e.status === 'moved').length
  const failed = batch.entries.filter((e) => e.status === 'failed').length
  migrateState.status = isMigrateCancelled() ? 'cancelled' : 'done'
  migrateState.phase = 'idle'
  migrateState.done = moved + failed
  migrateState.total = batch.entries.length
  migrateState.message = `已补搬 ${moved} 个${failed > 0 ? `，仍有 ${failed} 个没搬成` : ''}`
  migrateState.finishedAt = new Date().toISOString()
}

/** 取消：已进入删除的条目会尽力收尾（云端已删的必须搬完，不能半途停下） */
export function cancelMigrate(): void {
  if (migrateState.status !== 'running') return
  migrateState.cancelRequested = true
  migrateState.message = '正在停止…'
  cancelCloudDelete()
}

async function runApplyJob(batch: MigrateBatch, assets: AssetForMigrate[]): Promise<void> {
  const lib = getCurrentLibrary()
  if (!lib) throw new Error('照片库运行时已丢失')
  const fixups = collectMoveFixups()

  /** 云端已经删过、这次只补搬迁的（上次搬到一半失败） */
  const moveOnly = assets.filter((a) => fixups.has(a.id))
  const needDelete = assets.filter((a) => !fixups.has(a.id))

  // —— ① 执行前复核（预检之后文件可能被动过） ——
  const deletable: AssetForMigrate[] = []
  for (const a of needDelete) {
    const local = verifyLocal(a)
    const target = local.kind === 'ok' ? verifyTarget(a) : local
    if (local.kind !== 'ok' || target.kind !== 'ok') {
      const reason = local.kind !== 'ok' ? local.detail : target.detail
      batch.entries.push(failedEntry(a, a.relTarget, false, reason ?? '本地校验未通过'))
      continue
    }
    deletable.push(a)
  }
  writeBatch(batch)

  // —— ② 删云端（一次进程，清单只含复核通过的项） ——
  if (deletable.length > 0 && !isMigrateCancelled()) {
    const tmp = runTmpDir(lib.cache_dir, batch.batchId)
    fs.mkdirSync(tmp, { recursive: true })
    const emptyDir = path.join(tmp, 'empty')
    fs.mkdirSync(emptyDir, { recursive: true })
    const listPath = path.join(tmp, 'delete-list.txt')
    const built = buildDeleteList(deletable.map(toDeleteEntry))
    for (const skip of built.skipped) {
      const row = deletable.find((a) => a.id === skip.id)
      if (row) batch.entries.push(failedEntry(row, row.relTarget, false, skip.reason))
    }
    if (built.ids.length > 0) {
      fs.writeFileSync(listPath, built.text, 'utf8')
      const res = await runCloudDelete({
        account: lib.account as string,
        directory: emptyDir,
        cookieDir: lib.cookie_dir,
        listPath,
        max: built.ids.length,
        dryRun: false,
      })
      const byId = new Map(deletable.map((a) => [a.id, a]))
      const listEntries = built.ids.map((id) => toDeleteEntry(byId.get(id) as AssetForMigrate))
      const parsed = parseDeleteLog(res.lines)
      const hit = mapSucceededToLines(built.ids, listEntries, parsed.succeeded)
      built.ids.forEach((id, index) => {
        const a = byId.get(id) as AssetForMigrate
        if (hit.has(id)) {
          // 云端已删的证据先落台账：进程若在搬迁途中被杀，下次只补搬迁
          batch.entries.push({
            id,
            filename: a.filename,
            size: a.file_size,
            dateTaken: a.taken_at_local,
            fromPath: a.file_path.replace(/\\/g, '/'),
            toPath: a.relTarget.replace(/\\/g, '/'),
            cloudDeleted: true,
            status: 'pending-move',
            at: new Date().toISOString(),
          })
        } else {
          const bad = parsed.byLine.get(index + 1)
          const reason =
            bad?.kind === 'ambiguous'
              ? '云端有多个同名文件，未删除'
              : bad?.kind === 'not-found'
                ? '云端未找到（可能已被删除或替换）'
                : res.timedOut
                  ? '云端操作超时，未确认'
                  : '云端未确认删除结果'
          batch.entries.push(failedEntry(a, a.relTarget, false, reason))
        }
      })
      writeBatch(batch)
    }
    cleanupTmp(tmp)
  }

  // —— ③ 搬迁（含上次没搬完的） ——
  //
  // 进度条分母在这里重设：删除阶段结束后 `batch.entries` 才定稿（预检内失败、云端未命中的
  // 条目都已经写进去了）。沿用开头那个 `found.length` 会让分母永远大于 `done` 能到的最大值，
  // 进度条停在 90% 左右——「迁移完成了但条没满」比不动更让人困惑。
  migrateState.total = batch.entries.length
  migrateState.done = batch.entries.filter((e) => e.status !== 'pending-move').length
  migrateState.phase = 'moving'
  migrateState.message = '正在搬到导入目录…'

  const toMove: { asset: AssetForMigrate; absTarget: string; entry: MigrateLedgerEntry }[] = []
  for (const entry of batch.entries) {
    if (entry.status !== 'pending-move') continue
    const asset = assets.find((a) => a.id === entry.id)
    if (!asset) continue
    toMove.push({ asset, absTarget: path.join(lib.library_root, entry.toPath), entry })
  }
  for (const a of moveOnly) {
    const prev = fixups.get(a.id)
    if (!prev) continue
    const existing = batch.entries.find((e) => e.id === a.id)
    const entry: MigrateLedgerEntry = existing ?? {
      ...prev,
      at: new Date().toISOString(),
    }
    if (!existing) batch.entries.push(entry)
    toMove.push({ asset: a, absTarget: path.join(lib.library_root, prev.toPath), entry })
  }

  if (toMove.length > 0) {
    // 监听常驻维护模式（同 runFixupJob）：不关闭底层句柄，自身搬迁事件被屏蔽，
    // 外部变更进入 deferred dirty，退出后恢复普通监听并自动补扫
    const watchLib = libraryPaths()
    const watchScope = enterLibraryMaintenanceWatch(watchLib)
    try {
      for (const item of toMove) {
        migrateState.current = item.asset.filename
        try {
          // DB 里的相对路径以「实际落点」为准，避免 relTarget 与实际文件不一致
          const relTarget = path.relative(lib.library_root, item.absTarget)
          watchScope.markSelfMutations([item.asset.absPath, item.absTarget])
          await moveOne(item.asset, item.absTarget, relTarget)
          item.entry.status = 'moved'
          item.entry.error = undefined
        } catch (err) {
          item.entry.status = 'failed'
          item.entry.error = (err as Error).message
        }
        migrateState.done++
        // 每搬完一条就落盘：断电后能准确知道哪些已搬、哪些还没
        writeBatch(batch)
      }
    } finally {
      watchScope.exit()
    }
  }

  // —— ④ 收尾：定向校验，必要时才退回全库扫描 ——
  //
  // 为什么不再无条件跑 runScan：它要 walk 整库（两万级文件，实测约 14 秒），
  // 是这一单里除 icloudpd 启动外最大的一块成本，而这一单到底改了什么我们是清楚的 ——
  // 只改了「这批条目」的 file_path 与 source。定向校验把这些逐条核对一遍（几十毫秒），
  // 任何一条对不上才退回全库扫描兜底。
  //
  // 不跑全库扫描也不会漏掉孤儿行：我们改的是同一条资产的路径，旧的 icloud/ 路径并没有留下多余的行，
  // 而「文件不见了」这类问题本来就会被下一次增量扫描（watcher / 启动 / 手动）发现。
  const movedEntries = batch.entries.filter((e) => e.status === 'moved')
  migrateState.phase = 'scanning'
  migrateState.current = null
  migrateState.message = '正在校验搬迁结果…'
  const problems = verifyMovedEntries(movedEntries, lib.library_root)
  if (problems.length > 0) {
    // 有对不上的：这时不信自己的定向校验，退回全库扫描（并把原因写进日志，便于事后定位）
    log.warn(
      `[migrate] 定向校验发现 ${problems.length} 处问题，退回全库扫描：`,
      problems.slice(0, 5).join('；'),
    )
    migrateState.message = '正在更新索引…'
    const scanTicker = setInterval(() => {
      if (scanProgress.status === 'scanning' && scanProgress.totalFiles > 0) {
        migrateState.message = `正在更新索引… ${scanProgress.scannedFiles.toLocaleString('zh-CN')} / ${scanProgress.totalFiles.toLocaleString('zh-CN')} 个文件`
      }
    }, 400)
    try {
      await runLibraryScan(libraryPathsOf(lib), 'migrate', {
        allowSkipUnchanged: false,
        reuseManifest: true,
      })
    } catch (err) {
      log.warn('[migrate] 收尾扫描失败（下次增量会补上）', (err as Error).message)
    } finally {
      clearInterval(scanTicker)
    }
  }

  // finishedAt 记在扫描之后：台账里的「耗时」要能对上用户实际等待的时间
  batch.finishedAt = new Date().toISOString()
  writeBatch(batch)

  const moved = batch.entries.filter((e) => e.status === 'moved').length
  const failed = batch.entries.filter((e) => e.status === 'failed')
  const cloudOnly = batch.entries.filter((e) => e.cloudDeleted && e.status !== 'moved').length
  migrateState.status = isMigrateCancelled() ? 'cancelled' : 'done'
  migrateState.phase = 'idle'
  migrateState.done = moved + failed.length
  migrateState.total = batch.entries.length
  migrateState.message = `已迁移 ${moved} 个${failed.length > 0 ? `，失败 ${failed.length} 个` : ''}${
    cloudOnly > 0 ? `，其中 ${cloudOnly} 个云端已删但本地未搬成` : ''
  }`
  migrateState.finishedAt = new Date().toISOString()
}

/**
 * 定向校验：这次搬过的每一条，文件在不在新路径、DB 行是不是指向它。
 *
 * 三件事逐条核对（任一不符都算问题，由调用方退回全库扫描）：
 *   ① 落点文件存在；
 *   ② 索引行的 file_path 与落点一致（统一成 `/` 再比，DB 里是反斜杠）；
 *   ③ source 已变成 import。
 *
 * 返回值只用于「要不要退回全库扫描」与日志，不改任何数据 —— 发现问题的正确处置是让扫描去修。
 */
function verifyMovedEntries(entries: MigrateLedgerEntry[], libRoot: string): string[] {
  if (entries.length === 0) return []
  const problems: string[] = []
  const stmt = getDb().prepare(`SELECT file_path, source FROM assets WHERE id = ?`)
  for (const e of entries) {
    const abs = path.join(libRoot, e.toPath)
    let exists = false
    try {
      exists = fs.statSync(abs).isFile()
    } catch {
      exists = false
    }
    if (!exists) {
      problems.push(`${e.filename}：${e.toPath} 不存在`)
      continue
    }
    const row = stmt.get(e.id) as { file_path: string; source: string } | undefined
    if (!row) {
      problems.push(`${e.filename}：索引里找不到 id=${e.id}`)
      continue
    }
    if (row.file_path.replace(/\\/g, '/') !== e.toPath) {
      problems.push(`${e.filename}：索引指向 ${row.file_path}，实际在 ${e.toPath}`)
      continue
    }
    if (row.source !== 'import') problems.push(`${e.filename}：source 仍是 ${row.source}`)
  }
  return problems
}

/** 搬迁单个文件：rename → 改 DB 行；DB 失败时把文件挪回去（不留「文件在 A、索引说 B」） */
async function moveOne(asset: AssetForMigrate, absTarget: string, relTarget: string): Promise<void> {
  fs.mkdirSync(path.dirname(absTarget), { recursive: true })
  if (fs.existsSync(absTarget)) throw new Error('目标路径已被占用')
  await moveFileCrossSafe(asset.absPath, absTarget)
  try {
    markAsImported(asset.id, relTarget)
  } catch (err) {
    try {
      await moveFileCrossSafe(absTarget, asset.absPath)
    } catch {
      // 挪不回去也不能再抛：原错误更能说明问题
    }
    throw err
  }
}

function failedEntry(
  a: AssetForMigrate,
  relTarget: string,
  cloudDeleted: boolean,
  reason: string,
): MigrateLedgerEntry {
  return {
    id: a.id,
    filename: a.filename,
    size: a.file_size,
    dateTaken: a.taken_at_local,
    fromPath: a.file_path.replace(/\\/g, '/'),
    toPath: relTarget.replace(/\\/g, '/'),
    cloudDeleted,
    status: 'failed',
    error: reason,
    at: new Date().toISOString(),
  }
}
