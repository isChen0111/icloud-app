/**
 * 云端对齐检查路由
 *
 * 端点一览：
 *   POST   /api/clouddiff/scan           启动对比（单任务，与同步/认证/导入/扫描互斥）
 *   GET    /api/clouddiff/state          任务状态 + 最近报告摘要 + 回收区概览（前端 1s 轮询）
 *   DELETE /api/clouddiff/scan           取消
 *   GET    /api/clouddiff/items          分组分页（cloudOnly / localOnly / review）
 *   GET    /api/clouddiff/ids            某组全部 id（「全选本组」用，避免前端逐页收集）
 *   POST   /api/clouddiff/apply          执行清理（服务端白名单 + size/mtime 复核）
 *   GET    /api/clouddiff/trash          回收区批次
 *   POST   /api/clouddiff/trash/restore  恢复
 *   DELETE /api/clouddiff/trash          彻底删除（整批 / 清空）
 *
 * 所有写操作都先过 libraryBusyGuard：导入/同步/扫描在跑时一律 409。
 */
import type { FastifyInstance } from 'fastify'
import { getCurrentLibrary } from '../context.js'
import { isSyncBusy } from '../icloudpd/sync.js'
import { authStatus } from '../icloudpd/auth.js'
import { isImportBusy } from '../import/state.js'
import { scanProgress } from '../scanner/index.js'
import {
  applyCleanup,
  cancelCloudDiff,
  purgeTrash,
  restoreTrash,
  startCloudDiff,
  trashOverview,
} from '../clouddiff/index.js'
import { cloudDiffState, isCloudDiffBusy } from '../clouddiff/state.js'
import { getActiveReport, listTrashBatches } from '../clouddiff/store.js'
import type { DiffGroup } from '../clouddiff/types.js'
import { libraryBusyGuard } from './libraries.js'

const GROUPS: DiffGroup[] = ['cloudOnly', 'localOnly', 'review']

/** 认证会话是否在跑（与 diff 共用 cookie 目录，必须互斥） */
function authBusy(): boolean {
  const s = authStatus()
  return s != null && ['starting', 'waiting_password', 'waiting_code'].includes(s.stage)
}

/** 对外状态（去掉 pid 这类内部字段） */
function publicState(): Record<string, unknown> {
  return {
    status: cloudDiffState.status,
    phase: cloudDiffState.phase,
    libraryId: cloudDiffState.libraryId,
    runId: cloudDiffState.runId,
    message: cloudDiffState.message,
    cloudFiles: cloudDiffState.cloudFiles,
    localFiles: cloudDiffState.localFiles,
    startedAt: cloudDiffState.startedAt,
    finishedAt: cloudDiffState.finishedAt,
  }
}

/** 当前库的有效报告（跨库的旧报告一律当不存在） */
function currentReport(): ReturnType<typeof getActiveReport> {
  const report = getActiveReport()
  const lib = getCurrentLibrary()
  if (!report || !lib || report.libraryId !== lib.id) return null
  return report
}

/**
 * 统一的前置互斥检查。
 * 缺一条都会出现「两个 icloudpd 同时写 cookie」或「扫描与删除互相踩」。
 */
function busyReason(includeSelf: boolean): string | null {
  if (includeSelf && isCloudDiffBusy()) return '已有对比任务在执行，请等待完成或取消'
  if (isSyncBusy()) return '同步任务执行中，请先等待完成或取消'
  if (authBusy()) return '正在登录 iCloud，请先完成或取消登录'
  if (isImportBusy()) return '照片导入进行中，请等待完成或取消'
  if (scanProgress.status === 'scanning') return '照片库扫描进行中，请稍候'
  return null
}

export async function registerCloudDiffRoutes(app: FastifyInstance): Promise<void> {
  app.post('/api/clouddiff/scan', async (_req, reply) => {
    const reason = busyReason(true)
    if (reason) return reply.code(409).send({ error: reason })
    const result = startCloudDiff()
    if (!result.ok) return reply.code(409).send({ error: result.message })
    return reply.code(202).send({ ok: true, runId: result.runId, state: publicState() })
  })

  app.get('/api/clouddiff/state', async (_req, reply) => {
    const report = currentReport()
    return reply.send({
      state: publicState(),
      // 报告只给摘要：完整列表走 /items 分页，避免几千条一次性塞进响应
      report: report
        ? {
            runId: report.runId,
            createdAt: report.createdAt,
            integrity: report.integrity,
            counts: report.counts,
          }
        : null,
      trash: trashOverview(),
    })
  })

  app.delete('/api/clouddiff/scan', async (_req, reply) => {
    cancelCloudDiff()
    return reply.send({ ok: true, state: publicState() })
  })

  app.get('/api/clouddiff/items', async (req, reply) => {
    const query = req.query as { runId?: string; group?: string; offset?: string; limit?: string }
    const group = query.group as DiffGroup
    if (!GROUPS.includes(group)) {
      return reply.code(400).send({ error: "group must be 'cloudOnly', 'localOnly' or 'review'" })
    }
    const limit = query.limit === undefined ? 100 : Number(query.limit)
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
      return reply.code(400).send({ error: 'limit must be an integer between 1 and 500' })
    }
    const offset = query.offset === undefined ? 0 : Number(query.offset)
    if (!Number.isInteger(offset) || offset < 0) {
      return reply.code(400).send({ error: 'offset must be a non-negative integer' })
    }
    const report = currentReport()
    if (!report || (query.runId && report.runId !== query.runId)) {
      return reply.code(404).send({ error: '对比结果不存在或已过期，请重新对比' })
    }
    const all = report.groups[group]
    return reply.send({
      runId: report.runId,
      group,
      total: all.length,
      offset,
      items: all.slice(offset, offset + limit),
    })
  })

  app.get('/api/clouddiff/ids', async (req, reply) => {
    const query = req.query as { runId?: string; group?: string }
    const group = query.group as DiffGroup
    if (!GROUPS.includes(group)) {
      return reply.code(400).send({ error: "group must be 'cloudOnly', 'localOnly' or 'review'" })
    }
    const report = currentReport()
    if (!report || (query.runId && report.runId !== query.runId)) {
      return reply.code(404).send({ error: '对比结果不存在或已过期，请重新对比' })
    }
    // 只有 localOnly 有 assetId；另外两组返回空数组（前端「全选」只对本组有意义）。
    // bytes 一起返回：全选后前端要显示「已选 1234 项 · 2.3 GB」，逐页累加既慢又会漏
    // （分页期间报告可能变），服务端一次汇总最准。
    const ids =
      group === 'localOnly'
        ? report.groups.localOnly.map((item) => item.id)
        : []
    const bytes =
      group === 'localOnly'
        ? report.groups.localOnly.reduce((sum, item) => sum + (item.size ?? 0), 0)
        : 0
    return reply.send({ runId: report.runId, ids, bytes })
  })

  app.post('/api/clouddiff/apply', async (req, reply) => {
    const busy = libraryBusyGuard('delete-asset')
    if (busy) return reply.code(409).send({ error: busy })
    if (isCloudDiffBusy()) return reply.code(409).send({ error: '对比任务执行中，请等待完成后再清理' })

    const body = req.body as { runId?: unknown; ids?: unknown } | null
    const runId = typeof body?.runId === 'string' ? body.runId : ''
    const ids = Array.isArray(body?.ids)
      ? [...new Set(body.ids.map(Number).filter((n) => Number.isInteger(n) && n > 0))].slice(0, 5000)
      : []
    if (!runId) return reply.code(400).send({ error: 'runId required' })
    if (ids.length === 0) return reply.code(400).send({ error: 'ids required' })

    const outcome = applyCleanup(runId, ids)
    if (!outcome.ok) return reply.code(outcome.status).send({ error: outcome.error })
    return reply.code(outcome.failed.length > 0 ? 207 : 200).send({
      ok: true,
      batchId: outcome.batchId,
      moved: outcome.moved,
      skipped: outcome.skipped,
      failed: outcome.failed,
      remaining: outcome.remaining,
    })
  })

  app.get('/api/clouddiff/trash', async (_req, reply) => {
    const batches = listTrashBatches()
    return reply.send({
      batches,
      bytes: batches.reduce((sum, b) => sum + b.bytes, 0),
    })
  })

  app.post('/api/clouddiff/trash/restore', async (req, reply) => {
    const busy = libraryBusyGuard('delete-asset')
    if (busy) return reply.code(409).send({ error: busy })
    const body = req.body as { batchId?: unknown; ids?: unknown } | null
    const batchId = typeof body?.batchId === 'string' ? body.batchId : ''
    if (!batchId) return reply.code(400).send({ error: 'batchId required' })
    const ids = Array.isArray(body?.ids)
      ? body.ids.map(Number).filter((n) => Number.isInteger(n) && n > 0)
      : undefined
    const outcome = restoreTrash(batchId, ids)
    if (!outcome.ok) return reply.code(400).send({ error: outcome.error })
    return reply.code(outcome.failed.length > 0 ? 207 : 200).send({
      ok: true,
      restored: outcome.restored,
      failed: outcome.failed,
      note: outcome.restored > 0 ? '文件已移回原位置，正在重新入库' : undefined,
    })
  })

  app.delete('/api/clouddiff/trash', async (req, reply) => {
    const busy = libraryBusyGuard('delete-asset')
    if (busy) return reply.code(409).send({ error: busy })
    const body = req.body as { batchId?: unknown } | null
    const batchId = typeof body?.batchId === 'string' ? body.batchId : undefined
    const outcome = purgeTrash(batchId)
    if (!outcome.ok) return reply.code(400).send({ error: outcome.error })
    return reply.send({ ok: true })
  })
}
