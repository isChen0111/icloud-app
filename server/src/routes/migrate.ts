/**
 * 视频迁移路由
 *
 * 端点一览：
 *   GET    /api/migrate/candidates   候选（按容量降序，只读）
 *   POST   /api/migrate/precheck     预检（云端 dry-run，只读）
 *   POST   /api/migrate/apply        执行（删云端 + 搬本地），立即返回 batchId
 *   DELETE /api/migrate/apply        取消
 *   GET    /api/migrate/state        任务状态 + 进度 + 上一批结果（前端 1s 轮询）
 *
 * 所有写操作先过 assertIdle：导入/同步/对齐检查/扫描在跑时一律 409。
 * 这里额外检查「迁移自己在跑」，避免同一批文件被两次删除。
 */
import type { FastifyInstance } from 'fastify'
import { getCurrentLibrary } from '../context.js'
import { isSyncBusy } from '../icloudpd/sync.js'
import { authStatus } from '../icloudpd/auth.js'
import { isImportBusy } from '../import/state.js'
import { scanProgress } from '../scanner/index.js'
import { isCloudDiffBusy } from '../clouddiff/state.js'
import { cancelMigrate, precheckWithState, startApply, startMoveFixups } from '../migrate/index.js'
import { verdictStore } from '../migrate/verdicts.js'
import { isMigrateBusy, migrateState } from '../migrate/state.js'
import { buildProgress, listCandidates, MAX_BATCH, MIN_SIZE_OPTIONS } from '../migrate/candidates.js'
import { listBatches, listFixups, summarizeLedger } from '../migrate/store.js'
import { cookieExists } from '../icloudpd/auth.js'
import { busyLibraryName } from './libraries.js'
import { assertIdle } from '../core/jobs.js'

/** 对外状态（去掉 pid 这类内部字段） */
function publicState(): Record<string, unknown> {
  return {
    status: migrateState.status,
    phase: migrateState.phase,
    libraryId: migrateState.libraryId,
    runId: migrateState.runId,
    message: migrateState.message,
    total: migrateState.total,
    done: migrateState.done,
    current: migrateState.current,
    startedAt: migrateState.startedAt,
    finishedAt: migrateState.finishedAt,
  }
}

/** 当前库是否具备迁移条件（已认证 + cookie 在盘） */
function canMigrateNow(): boolean {
  const lib = getCurrentLibrary()
  if (!lib || !lib.account || lib.auth_status !== 'authed') return false
  return cookieExists(lib.cookie_dir)
}

function authBusy(): boolean {
  const s = authStatus()
  return s != null && ['starting', 'waiting_password', 'waiting_code'].includes(s.stage)
}

/** 与 clouddiff 同一套互斥口径（共用 cookie 目录，且都会动同一批文件） */
function busyReason(includeSelf: boolean): string | null {
  if (includeSelf && isMigrateBusy()) return '已有迁移任务在执行，请等待完成或停止'
  if (isSyncBusy()) return '同步任务执行中，请先等待完成或取消'
  if (authBusy()) return '正在登录 iCloud，请先完成或取消登录'
  if (isCloudDiffBusy()) return '云端对齐检查执行中，请先等待完成或取消'
  if (isImportBusy()) return '照片导入进行中，请等待完成或取消'
  if (scanProgress.status === 'scanning') return '照片库扫描进行中，请稍候'
  return null
}

/** 前端传上来的 id 数组：去重、过滤非法值、按单批上限截断 */
function parseIds(input: unknown): number[] {
  if (!Array.isArray(input)) return []
  const seen = new Set<number>()
  for (const raw of input) {
    const n = Number(raw)
    if (Number.isInteger(n) && n > 0) seen.add(n)
  }
  return [...seen].slice(0, MAX_BATCH)
}

export async function registerMigrateRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/migrate/candidates', async (req, reply) => {
    const query = req.query as { minSize?: string; limit?: string }
    const minSize = query.minSize === undefined ? 0 : Number(query.minSize)
    if (
      !Number.isInteger(minSize) ||
      !MIN_SIZE_OPTIONS.includes(minSize as (typeof MIN_SIZE_OPTIONS)[number])
    ) {
      return reply.code(400).send({ error: `minSize 只能是 ${MIN_SIZE_OPTIONS.join(' / ')}` })
    }
    const limit = query.limit === undefined ? MAX_BATCH : Number(query.limit)
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_BATCH) {
      return reply.code(400).send({ error: `limit 必须是 1 到 ${MAX_BATCH} 之间的整数` })
    }
    return reply.send(listCandidates({ minSize, limit }))
  })

  app.post('/api/migrate/precheck', async (req, reply) => {
    const reason = busyReason(true)
    if (reason) return reply.code(409).send({ error: reason })
    const body = req.body as { ids?: unknown } | null
    const ids = parseIds(body?.ids)
    if (ids.length === 0) return reply.code(400).send({ error: 'ids required' })
    const outcome = await precheckWithState(ids)
    if (!outcome.ok) return reply.code(outcome.status ?? 500).send({ error: outcome.error })
    return reply.send({ ok: true, report: outcome.report })
  })

  app.post('/api/migrate/apply', async (req, reply) => {
    const busy = assertIdle('delete-asset', { nameOf: busyLibraryName })
    if (busy) return reply.code(409).send({ error: busy })
    const reason = busyReason(true)
    if (reason) return reply.code(409).send({ error: reason })

    // 不再要求 runId：准入条件变成「每个 id 都有新鲜的 ok 结论」（见 startApply）。
    // 这样用户可以分几次预检（先 2 项、再加 1 项），最后一次执行，不必整批重跑。
    const body = req.body as { ids?: unknown } | null
    const ids = parseIds(body?.ids)
    if (ids.length === 0) return reply.code(400).send({ error: 'ids required' })

    const outcome = startApply(ids)
    if (!outcome.ok) return reply.code(outcome.status ?? 400).send({ error: outcome.error })
    return reply.code(202).send({ ok: true, batchId: outcome.batchId, state: publicState() })
  })

  app.delete('/api/migrate/apply', async (_req, reply) => {
    cancelMigrate()
    return reply.send({ ok: true, state: publicState() })
  })

  /**
   * 补搬：把「云端已删、本地没搬成」的条目搬进导入目录，不碰云端。
   *
   * 不接收 ids：条目一律由服务端从台账算出来。前端只表达「我要补搬」这一个意图，
   * 这样既不会漏掉用户看不见的条目，也不会让前端有机会指定任意 assetId。
   */
  app.post('/api/migrate/fixups/move', async (_req, reply) => {
    const busy = assertIdle('delete-asset', { nameOf: busyLibraryName })
    if (busy) return reply.code(409).send({ error: busy })
    const reason = busyReason(true)
    if (reason) return reply.code(409).send({ error: reason })
    const outcome = startMoveFixups()
    if (!outcome.ok) return reply.code(outcome.status ?? 400).send({ error: outcome.error })
    return reply.code(202).send({
      ok: true,
      batchId: outcome.batchId,
      skipped: outcome.skipped,
      state: publicState(),
    })
  })

  app.get('/api/migrate/state', async (_req, reply) => {
    const counts = verdictStore.counts()
    const batches = listBatches()
    const latest = batches[0] ?? null
    return reply.send({
      state: publicState(),
      progress: buildProgress(),
      // 只给汇总：逐条结论走 /verdicts（StorageView 每 2 秒轮询 state，不该背这么大载荷）
      verdicts: {
        ok: counts.ok,
        bad: counts.bad,
        total: counts.total,
        updatedAt: verdictStore.lastUpdatedAt,
      },
      // 上一批的失败明细：用户关掉窗口后再打开，也要能看到「哪几个没成、为什么」
      lastBatch: latest
        ? {
            batchId: latest.batchId,
            startedAt: latest.startedAt,
            finishedAt: latest.finishedAt,
            moved: latest.entries.filter((e) => e.status === 'moved').length,
            failed: latest.entries
              .filter((e) => e.status === 'failed')
              .map((e) => ({ id: e.id, filename: e.filename, reason: e.error ?? '' })),
            cloudOnly: latest.entries.filter((e) => e.cloudDeleted && e.status !== 'moved').length,
          }
        : null,
      ledger: summarizeLedger(),
      // 待补搬的明细（前 20 条）：存储页红条要能说清「是哪几条」，而不是只给一个数字。
      // 台账目录可能上百个批次文件，所以 store 层面按 cacheDir 做了缓存。
      fixups: listFixups(20),
      canMigrate: canMigrateNow(),
      libraryId: getCurrentLibrary()?.id ?? 0,
    })
  })

  // 逐条结论（重开窗口时恢复「可迁移」徽标，避免整批重跑）
  app.get('/api/migrate/verdicts', async (_req, reply) => {
    return reply.send({
      libraryId: getCurrentLibrary()?.id ?? 0,
      updatedAt: verdictStore.lastUpdatedAt,
      items: verdictStore.snapshot(),
    })
  })
}
