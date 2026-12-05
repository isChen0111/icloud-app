/**
 * 云端对齐检查：编排（扫描本地 → 拉云端清单 → 对比 → 落盘 / 执行清理）
 *
 * 单向语义（很重要）：
 *   云端是唯一事实源。本模块**只会移动/删除本地 icloud/ 下的文件**，
 *   任何写云端的能力都不存在（参数白名单见 args.ts）。
 *
 * 安全链：
 *   ① 与同步 / 认证 / 导入 / 扫描互斥（共用 cookie 目录与库目录）；
 *   ② 清单不可信时报告照出，但 apply 直接拒绝；
 *   ③ apply 只接受「当前报告 localOnly 组里出现过」的 id，逐个复核 size+mtime；
 *   ④ 文件先移进回收区再删 DB 行，任何一步失败都保留资产记录。
 */
import fs from 'node:fs'
import path from 'node:path'
import { config } from '../config.js'
import { getDb } from '../db/index.js'
import { getCurrentLibrary } from '../context.js'
import type { LibraryRow } from '../db/libraries.js'
import { cookieExists } from '../icloudpd/auth.js'
import { deleteAssetById, runScan, scanProgress } from '../scanner/index.js'
import { resolveInsideRoot } from '../utils/path.js'
import { collectCloudInventory, cancelInventory, type InventoryResult } from './inventory.js'
import { matchCloudDiff, type LocalAssetInput } from './match.js'
import { evaluateIntegrity } from './integrity.js'
import { cloudDiffState, isCloudDiffBusy, isCloudDiffCancelled, resetCloudDiffState } from './state.js'
import {
  clearAllTrash,
  deleteTrashBatch,
  getActiveReport,
  isValidBatchId,
  listTrashBatches,
  newBatchId,
  newRunId,
  readTrashBatch,
  saveReport,
  trashBatchDir,
  writeTrashBatch,
  type TrashBatchSummary,
} from './store.js'
import type { DiffIntegrity, DiffReport, LocalOnlyItem, TrashBatch, TrashFile, TrashItem } from './types.js'

/* ============ 启动与取消 ============ */

export interface StartResult {
  ok: boolean
  message: string
  runId?: string
}

/**
 * 启动一次对比。
 *
 * 前置条件与同步一致：激活库、已认证、cookie 在盘。
 * 另外拒绝「扫描进行中」——对比的第一步就是对账扫描，两个扫描排队只会让用户干等。
 */
export function startCloudDiff(): StartResult {
  if (isCloudDiffBusy()) return { ok: false, message: '已有对比任务在执行，请等待完成或取消' }
  const lib = getCurrentLibrary()
  if (!lib) return { ok: false, message: '当前没有激活的照片库' }
  if (!lib.account || lib.auth_status !== 'authed') {
    return {
      ok: false,
      message:
        lib.auth_status === 'expired'
          ? '该库的 iCloud 链接已过期，请重新登录后再对比'
          : '该库尚未完成 iCloud 链接，请先在设置中心登录',
    }
  }
  if (!cookieExists(lib.cookie_dir)) {
    return { ok: false, message: 'cookie 文件缺失，请重新登录 iCloud 后再对比' }
  }
  if (scanProgress.status === 'scanning') {
    return { ok: false, message: '照片库扫描进行中，请稍候再发起对比' }
  }

  resetCloudDiffState()
  const runId = newRunId()
  cloudDiffState.status = 'running'
  cloudDiffState.phase = 'scanning'
  cloudDiffState.libraryId = lib.id
  cloudDiffState.runId = runId
  cloudDiffState.message = '正在校准本地索引…'
  cloudDiffState.startedAt = new Date().toISOString()

  void runJob(lib, runId).catch((err) => {
    if (isCloudDiffCancelled()) return
    cloudDiffState.status = 'error'
    cloudDiffState.phase = 'idle'
    cloudDiffState.message = `对比失败：${(err as Error).message}`
    cloudDiffState.finishedAt = new Date().toISOString()
  })
  return { ok: true, message: '已开始对比', runId }
}

/** 取消（只对当前任务有效；扫描阶段无法中断，会等扫描结束后退出） */
export function cancelCloudDiff(): void {
  cancelInventory()
  if (cloudDiffState.status === 'running') {
    cloudDiffState.status = 'cancelled'
    cloudDiffState.phase = 'idle'
    cloudDiffState.message = '任务已取消'
    cloudDiffState.finishedAt = new Date().toISOString()
  }
}

/** 探针目录：每次对比一个全新的空目录（必须为空，否则已有文件会被 icloudpd 跳过） */
function probeDirOf(runId: string): string {
  return path.join(config.cacheDir, 'cloud-probe', runId)
}

/** 任务主体 */
async function runJob(lib: LibraryRow, runId: string): Promise<void> {
  const probeDir = probeDirOf(runId)
  try {
    // ① 先对账：DB 与磁盘不一致时，任何对比结论都不可信
    await runScan('manual')
    if (isCloudDiffCancelled()) return

    // ② 云端清单（空探针目录）
    cloudDiffState.phase = 'listing'
    cloudDiffState.message = '正在读取云端清单…'
    fs.rmSync(probeDir, { recursive: true, force: true })
    fs.mkdirSync(probeDir, { recursive: true })
    const inventory = await collectCloudInventory({
      account: lib.account!,
      probeDir,
      cookieDir: lib.cookie_dir,
      onProgress: (count) => {
        cloudDiffState.cloudFiles = count
        cloudDiffState.message = `正在读取云端清单… 已解析 ${count} 项`
      },
    })
    if (isCloudDiffCancelled()) return

    // ③ 对比
    cloudDiffState.phase = 'comparing'
    cloudDiffState.message = '正在对比本地与云端…'
    const local = loadLocalAssets()
    cloudDiffState.localFiles = local.fileCount
    const result = matchCloudDiff(local.assets, inventory.files.map((f) => ({ relPath: f.relPath })))

    // ④ 可信度 + 落盘
    cloudDiffState.phase = 'saving'
    const integrity = evaluateIntegrity({
      inventory,
      localFiles: local.fileCount,
    })
    const report: DiffReport = {
      runId,
      libraryId: lib.id,
      createdAt: new Date().toISOString(),
      integrity,
      counts: result.counts,
      groups: result.groups,
    }
    saveReport(report)
    cloudDiffState.status = 'done'
    cloudDiffState.phase = 'idle'
    const sizeNote =
      result.sizePaired > 0 ? `（其中 ${result.sizePaired} 个同名文件按字节数一一对齐）` : ''
    cloudDiffState.message = integrity.ok
      ? `对比完成：云端独有 ${result.counts.cloudOnly}、本地独有 ${result.counts.localOnly}、待确认 ${result.counts.review}${sizeNote}`
      : `对比完成，但结果不可信：${integrity.reasons[0]}`
    cloudDiffState.finishedAt = new Date().toISOString()
  } finally {
    // 探针目录里可能有 icloudpd 写的临时文件；对比结束即清理
    try {
      fs.rmSync(probeDir, { recursive: true, force: true })
    } catch {
      // 忽略：下次 runId 不同，不会复用
    }
    cloudDiffState.pid = null
  }
}

/* ============ 本地清单 ============ */

interface LocalLoad {
  assets: LocalAssetInput[]
  fileCount: number
}

/** 读取本地 icloud 资产（实况算 2 个文件） */
function loadLocalAssets(): LocalLoad {
  const rows = getDb()
    .prepare(
      `SELECT id, file_path, filename, type, date_taken, file_size, file_mtime, live_video
       FROM assets WHERE source = 'icloud'`,
    )
    .all() as {
    id: number
    file_path: string
    filename: string
    type: 'photo' | 'video' | 'live'
    date_taken: string
    file_size: number | null
    file_mtime: number | null
    live_video: string | null
  }[]

  /**
   * 配对视频的字节数要现取：assets 表只给主图存了 file_size，实况视频没有独立行。
   *
   * 为什么对比需要它：iCloud 里同名不同内容的文件（不同设备同命名规则的产物）
   * 下载时会被 icloudpd 改名为 `-<字节数>`，判断「这组同名文件其实是几份不同文件、
   * 能不能一一配上」的唯一依据就是每份的真实字节数。取不到（文件被占用、路径坏）
   * 就返回 null，让这组退回待确认，不猜。
   *
   * 开销：实况数千条 stat，本地磁盘是毫秒级；对比本身要跑几分钟网络清单，可忽略。
   */
  const statSize = (rel: string | null): number | null => {
    if (!rel) return null
    try {
      return fs.statSync(path.join(config.libraryRoot, rel)).size
    } catch {
      return null
    }
  }

  const assets: LocalAssetInput[] = rows.map((r) => ({
    id: r.id,
    path: r.file_path,
    filename: r.filename,
    type: r.type,
    dateTaken: r.date_taken,
    size: r.file_size,
    mtime: r.file_mtime,
    liveVideo: r.live_video,
    liveVideoSize: statSize(r.live_video),
  }))
  const fileCount = assets.reduce((sum, a) => sum + (a.liveVideo ? 2 : 1), 0)
  return { assets, fileCount }
}

/* 可信度判定见 integrity.ts（纯函数，便于单测） */

/* ============ 执行清理 ============ */

export interface ApplyFailure {
  id: number
  path: string
  code: string
}

export type ApplyOutcome =
  | {
      ok: true
      batchId: string
      moved: number
      /** 报告里 size/mtime 与磁盘不一致（文件被换过）而跳过 */
      skipped: number
      failed: ApplyFailure[]
      /** 清理后报告里剩下的可清理项 */
      remaining: number
    }
  | { ok: false; status: number; error: string }

/** 单文件移动：同盘 rename；跨盘（理论上不会）回落复制+删除 */
function moveFile(fromAbs: string, toAbs: string): void {
  fs.mkdirSync(path.dirname(toAbs), { recursive: true })
  try {
    fs.renameSync(fromAbs, toAbs)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err
    fs.copyFileSync(fromAbs, toAbs)
    fs.unlinkSync(fromAbs)
  }
}

/**
 * 把选中的本地独有项移进回收区，并删掉 DB 行。
 *
 * 拒绝条件（都不静默降级，返回明确文案）：
 *   - runId 不是当前报告：报告过期，可能对应的是另一批文件
 *   - 报告不可信：清单完整性没通过
 *   - id 不在报告的可清理清单里：防前端伪造 / 报告被替换
 */
export function applyCleanup(runId: string, ids: number[]): ApplyOutcome {
  const report = getActiveReport()
  if (!report || report.runId !== runId) {
    return { ok: false, status: 409, error: '对比结果已过期，请重新执行一次对比' }
  }
  if (!report.integrity.ok) {
    return { ok: false, status: 409, error: `对比结果不可信，禁止清理：${report.integrity.reasons[0]}` }
  }
  const candidates = new Map<number, LocalOnlyItem>(report.groups.localOnly.map((item) => [item.id, item]))
  const selected = [...new Set(ids)].filter((id) => Number.isInteger(id) && id > 0)
  if (selected.length === 0) return { ok: false, status: 400, error: 'ids required' }
  const outside = selected.filter((id) => !candidates.has(id))
  if (outside.length > 0) {
    return { ok: false, status: 400, error: `有 ${outside.length} 项不在本次对比的可清理清单内，请重新对比` }
  }
  const selectedSet = new Set(selected)

  const db = getDb()
  const batchId = newBatchId()
  const batchDir = trashBatchDir(batchId)
  const batch: TrashBatch = {
    batchId,
    libraryId: report.libraryId,
    runId,
    createdAt: new Date().toISOString(),
    items: [],
  }
  let moved = 0
  let skipped = 0
  const failed: ApplyFailure[] = []
  const deletedIds: number[] = []

  for (const item of report.groups.localOnly) {
    if (!selectedSet.has(item.id)) continue
    const row = db
      .prepare(`SELECT file_path, live_video, file_size, file_mtime, source FROM assets WHERE id = ?`)
      .get(item.id) as
      | { file_path: string; live_video: string | null; file_size: number | null; file_mtime: number | null; source: string | null }
      | undefined
    // 第 5 条防线：DB 里已经没有 / 已不是 icloud 来源 → 跳过，不误伤
    if (!row || row.source !== 'icloud') {
      skipped++
      continue
    }

    const rels = [row.file_path, row.live_video].filter((r): r is string => !!r)
    const verified: { rel: string; abs: string }[] = []
    let mismatch = false
    for (const rel of rels) {
      const abs = resolveInsideRoot(config.libraryRoot, rel)
      if (!abs) {
        // DB 里的路径越界（被篡改/写入方 bug）：拒绝，绝不移动到库外
        failed.push({ id: item.id, path: rel, code: 'INVALID_PATH' })
        mismatch = true
        continue
      }
      try {
        const st = fs.statSync(abs)
        // 报告过期 / 文件被覆盖：宁可跳过，也不删「已经不是当初那一份」的内容
        if (item.size !== null && st.size !== item.size) mismatch = true
        if (item.mtime !== null && Math.trunc(st.mtimeMs) !== item.mtime) mismatch = true
        verified.push({ rel, abs })
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue // 已经不在了：无需移动
        failed.push({ id: item.id, path: rel, code: (err as NodeJS.ErrnoException).code ?? 'UNKNOWN' })
        mismatch = true
      }
    }
    if (mismatch) {
      skipped++
      continue
    }

    // 逐个移动；任一失败 → 已移动的回滚，整条资产保留
    const movedFiles: TrashFile[] = []
    let errorCode: string | null = null
    for (const file of verified) {
      const toRel = file.rel.replace(/\\/g, '/')
      const dest = resolveInsideRoot(batchDir, toRel)
      if (!dest) {
        errorCode = 'INVALID_PATH'
        break
      }
      try {
        moveFile(file.abs, dest)
        movedFiles.push({ from: file.rel, to: toRel })
      } catch (err) {
        errorCode = (err as NodeJS.ErrnoException).code ?? 'UNKNOWN'
        for (const done of movedFiles) {
          try {
            moveFile(path.join(batchDir, done.to), path.join(config.libraryRoot, done.from))
          } catch {
            // 回滚失败：保留 manifest 的资产记录，交给用户手动处理
          }
        }
        movedFiles.length = 0
        break
      }
    }
    if (errorCode) {
      failed.push({ id: item.id, path: rels[0] ?? '', code: errorCode })
      continue
    }

    const trashItem: TrashItem = {
      assetId: item.id,
      filename: item.filename,
      files: movedFiles,
      size: item.size,
    }
    batch.items.push(trashItem)
    deletedIds.push(item.id)
  }

  // DB 行最后删：文件都处理干净了才动记录（与 DELETE /api/assets 的不变量一致）
  if (deletedIds.length > 0) {
    const tx = db.transaction((list: number[]) => {
      for (const id of list) deleteAssetById(id)
    })
    tx(deletedIds)
    moved = deletedIds.length
  }

  if (batch.items.length > 0) writeTrashBatch(batch)

  // 报告同步收缩：避免用户对着已经删掉的条目反复点
  const deleted = new Set(deletedIds)
  report.groups.localOnly = report.groups.localOnly.filter((item) => !deleted.has(item.id))
  report.counts.localOnly = report.groups.localOnly.length
  saveReport(report)

  return {
    ok: true,
    batchId,
    moved,
    skipped,
    failed,
    remaining: report.groups.localOnly.length,
  }
}

/* ============ 回收区 ============ */

export { listTrashBatches }
export type { TrashBatchSummary }

export interface RestoreOutcome {
  ok: boolean
  restored: number
  failed: ApplyFailure[]
  error?: string
}

/**
 * 恢复一个批次（或批次里的部分资产）。
 * 文件移回原位后触发一次扫描重新入库；不 await，接口先返回。
 */
export function restoreTrash(batchId: string, ids?: number[]): RestoreOutcome {
  if (!isValidBatchId(batchId)) return { ok: false, restored: 0, failed: [], error: 'invalid batchId' }
  const batch = readTrashBatch(batchId)
  if (!batch) return { ok: false, restored: 0, failed: [], error: '回收批次不存在' }

  const wanted = ids && ids.length > 0 ? new Set(ids) : null
  const failed: ApplyFailure[] = []
  const restoredIds = new Set<number>()

  for (const item of batch.items) {
    if (wanted && !wanted.has(item.assetId)) continue
    let errorCode: string | null = null
    const done: TrashFile[] = []
    for (const file of item.files) {
      const fromAbs = resolveInsideRoot(trashBatchDir(batchId), file.to)
      const toAbs = resolveInsideRoot(config.libraryRoot, file.from)
      if (!fromAbs || !toAbs) {
        errorCode = 'INVALID_PATH'
        break
      }
      try {
        if (fs.existsSync(toAbs)) throw Object.assign(new Error('target exists'), { code: 'EEXIST' })
        moveFile(fromAbs, toAbs)
        done.push(file)
      } catch (err) {
        errorCode = (err as NodeJS.ErrnoException).code ?? 'UNKNOWN'
        // 回滚已恢复的文件
        for (const d of done) {
          try {
            moveFile(path.join(config.libraryRoot, d.from), path.join(trashBatchDir(batchId), d.to))
          } catch {
            // 忽略
          }
        }
        break
      }
    }
    if (errorCode) {
      failed.push({ id: item.assetId, path: item.files[0]?.from ?? '', code: errorCode })
      continue
    }
    restoredIds.add(item.assetId)
  }

  if (restoredIds.size > 0) {
    batch.items = batch.items.filter((item) => !restoredIds.has(item.assetId))
    if (batch.items.length === 0) deleteTrashBatch(batchId)
    else writeTrashBatch(batch)
    // 重新入库：文件已回到 icloud/，扫描会把它们以原路径加回来
    void runScan('manual').catch((err) => console.error('[clouddiff] 恢复后扫描失败：', (err as Error).message))
  }

  return { ok: true, restored: restoredIds.size, failed }
}

/** 彻底删除（整批或清空）；不进系统回收站 —— 它本身就是应用内回收站 */
export function purgeTrash(batchId?: string): { ok: boolean; error?: string } {
  try {
    if (batchId) {
      if (!isValidBatchId(batchId)) return { ok: false, error: 'invalid batchId' }
      deleteTrashBatch(batchId)
    } else {
      clearAllTrash()
    }
    return { ok: true }
  } catch (err) {
    return { ok: false, error: (err as Error).message }
  }
}

/** 回收区总体积/批次（供状态接口顺带返回） */
export function trashOverview(): { batches: number; bytes: number } {
  const list = listTrashBatches()
  return { batches: list.length, bytes: list.reduce((sum, b) => sum + b.bytes, 0) }
}
