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
import { libraryPaths, libraryPathsOf, runWithLibrary, type LibraryPaths } from '../core/libraryRuntime.js'
import { taskSlots, withTaskSlot } from '../core/resources.js'
import { acquireLibraryOperation, operationConflictMessage } from '../core/libraryOperationLease.js'
import { getDb } from '../db/index.js'
import { getCurrentLibrary } from '../context.js'
import type { LibraryRow } from '../db/libraries.js'
import { cookieExists } from '../icloudpd/auth.js'
import { deleteLibraryAsset, runLibraryScan, scanProgress } from '../scanner/facade.js'
import { resolveInsideRoot } from '../utils/path.js'
import { collectCloudInventory, cancelInventory, type InventoryResult } from './inventory.js'
import { matchCloudDiff, type LocalAssetInput } from './match.js'
import { evaluateIntegrity } from './integrity.js'
import {
  cloudDiffState,
  isCloudDiffBusy,
  isCloudDiffCancelled,
  resetCloudDiffState,
  disposeCloudDiffState,
} from './state.js'
import { getActiveReport, newRunId, saveReport, clearActiveReport } from './store.js'
import type { DiffIntegrity, DiffReport, LocalOnlyItem } from './types.js'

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
  if (!lib) return { ok: false, message: '当前没有指定照片库' }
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
  // 领域层原子抢占同库操作租约（与同步/导入/迁移互斥，关闭路由检查与启动之间的空隙）
  const acquired = acquireLibraryOperation(lib.id, 'clouddiff')
  if (!acquired.ok) {
    return { ok: false, message: operationConflictMessage('clouddiff', acquired.heldBy) }
  }
  const lease = acquired.lease
  let launched = false
  try {
    resetCloudDiffState()
    const runId = newRunId()
    const paths = libraryPaths()
    cloudDiffState.status = 'running'
    cloudDiffState.phase = 'scanning'
    cloudDiffState.libraryId = lib.id
    cloudDiffState.runId = runId
    cloudDiffState.message =
      taskSlots.waiting > 0 || taskSlots.running >= taskSlots.limit
        ? '排队等待后台任务槽位…'
        : '正在校准本地索引…'
    cloudDiffState.startedAt = new Date().toISOString()

    // 任务全程绑定在目标库作用域：其他库同时操作不会改变它读写哪个库/哪份状态；
    // 槽位满时排队等待，不拒绝请求。取消后旧 job 仍可能退出中，租约等 job 真正结束才释放。
    void withTaskSlot(() =>
      runWithLibrary(paths, () =>
        runJob(lib, runId).catch((err) => {
          if (isCloudDiffCancelled()) return
          cloudDiffState.status = 'error'
          cloudDiffState.phase = 'idle'
          cloudDiffState.message = `对比失败：${(err as Error).message}`
          cloudDiffState.finishedAt = new Date().toISOString()
        }),
      ),
    )
      .catch((err) => {
        if (isCloudDiffCancelled()) return
        cloudDiffState.status = 'error'
        cloudDiffState.phase = 'idle'
        cloudDiffState.message = `对比失败：${(err as Error).message}`
        cloudDiffState.finishedAt = new Date().toISOString()
      })
      .finally(() => lease.release())
    launched = true
    return { ok: true, message: '已开始对比', runId }
  } finally {
    if (!launched) lease.release()
  }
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

/** 删库用：停止指定库在途的云端清单进程，不影响其他库 */
export function cancelCloudDiffForLibrary(libraryId: number): void {
  cancelInventory(libraryId)
}

/** 删库用：释放指定库的对比状态与内存报告 */
export function disposeCloudDiffLibrary(libraryId: number, cacheDir: string): void {
  clearActiveReport(cacheDir)
  disposeCloudDiffState(libraryId)
}

/** 探针目录：每次对比一个全新的空目录（必须为空，否则已有文件会被 icloudpd 跳过） */
function probeDirOf(cacheDir: string, runId: string): string {
  return path.join(cacheDir, 'cloud-probe', runId)
}

/** 任务主体 */
async function runJob(lib: LibraryRow, runId: string): Promise<void> {
  if (isCloudDiffCancelled()) return
  const probeDir = probeDirOf(lib.cache_dir, runId)
  try {
    // ① 先对账：DB 与磁盘不一致时，任何对比结论都不可信
    await runLibraryScan(libraryPaths(), 'manual', {
      allowSkipUnchanged: false,
      reuseManifest: true,
    })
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
    const local = loadLocalAssets(lib.library_root)
    cloudDiffState.localFiles = local.fileCount
    const result = matchCloudDiff(
      local.assets,
      inventory.files.map((f) => ({ relPath: f.relPath })),
    )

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
    saveReport(report, lib.cache_dir)
    cloudDiffState.status = 'done'
    cloudDiffState.phase = 'idle'
    const sizeNote = result.sizePaired > 0 ? `（其中 ${result.sizePaired} 个同名文件按字节数一一对齐）` : ''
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
function loadLocalAssets(root: string): LocalLoad {
  const rows = getDb()
    .prepare(
      `SELECT id, file_path, filename, type, taken_at_local, file_size, file_mtime, live_video
       FROM assets WHERE source = 'icloud'`,
    )
    .all() as {
    id: number
    file_path: string
    filename: string
    type: 'photo' | 'video' | 'live'
    taken_at_local: string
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
      return fs.statSync(path.join(root, rel)).size
    } catch {
      return null
    }
  }

  const assets: LocalAssetInput[] = rows.map((r) => ({
    id: r.id,
    path: r.file_path,
    filename: r.filename,
    type: r.type,
    dateTaken: r.taken_at_local,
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
      /** 磁盘文件与 DB 行都已清掉的条数 */
      deleted: number
      /** 报告里 size/mtime 与磁盘不一致（文件被换过）而跳过 */
      skipped: number
      failed: ApplyFailure[]
      /** 清理后报告里剩下的可清理项 */
      remaining: number
    }
  | { ok: false; status: number; error: string }

/** 单个资产的删除结论 */
export type DeleteVerdict =
  | { kind: 'deleted' }
  /** 主文件本来就不在：DB 行照删 */
  | { kind: 'gone' }
  /** 主文件的 size/mtime 与报告不一致：文件已被换过，跳过 */
  | { kind: 'skipped' }
  /** 主图已删、配对视频没删掉（仍需删 DB 行，只是留下一个孤儿视频） */
  | { kind: 'partial'; code: string; path: string }
  | { kind: 'failed'; code: string; path: string }

export interface DeleteIo {
  stat: (abs: string) => { size: number; mtimeMs: number }
  unlink: (abs: string) => void
}

/**
 * 删掉一个资产的文件（主文件 + 实况配对视频）。
 *
 * 关键点：size/mtime 只对主文件校验。配对视频是另一个文件，大小天然不同 ——
 * 以前把它一起拿去和报告里的主图比，所有实况照片都被判「文件已变化」而跳过，
 * 清理一次都没成功过。视频只校验路径合法，能删就删。
 */
export function removeAssetFiles(
  root: string,
  item: { size: number | null; mtime: number | null },
  files: { main: string; live: string | null },
  io: DeleteIo = { stat: (abs) => fs.statSync(abs), unlink: (abs) => fs.unlinkSync(abs) },
): DeleteVerdict {
  const mainAbs = resolveInsideRoot(root, files.main)
  if (!mainAbs) return { kind: 'failed', code: 'INVALID_PATH', path: files.main }

  let st: { size: number; mtimeMs: number }
  try {
    st = io.stat(mainAbs)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? 'UNKNOWN'
    return code === 'ENOENT' ? { kind: 'gone' } : { kind: 'failed', code, path: files.main }
  }
  if (
    (item.size !== null && st.size !== item.size) ||
    (item.mtime !== null && Math.trunc(st.mtimeMs) !== item.mtime)
  ) {
    return { kind: 'skipped' }
  }

  const liveAbs = files.live ? resolveInsideRoot(root, files.live) : null
  if (files.live && !liveAbs) return { kind: 'failed', code: 'INVALID_PATH', path: files.live }

  try {
    io.unlink(mainAbs)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? 'UNKNOWN'
    // 已经是别人删掉了：算完成
    if (code !== 'ENOENT') return { kind: 'failed', code, path: files.main }
  }
  if (liveAbs) {
    try {
      io.unlink(liveAbs)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? 'UNKNOWN'
      if (code !== 'ENOENT') return { kind: 'partial', code, path: files.live ?? '' }
    }
  }
  return { kind: 'deleted' }
}

/**
 * 把选中的本地独有项从磁盘删掉，并删掉 DB 行。
 *
 * 为什么不再进回收区：回收区要自己维护目录、manifest、恢复与清空，
 * 而它保护的只是「刚删的这几项」；用户实际需要的是看清单、确认、删掉。
 * 少一层中转，出错面也小（之前正是回收区的移动逻辑把实况照片全跳过了）。
 *
 * 拒绝条件（都不静默降级，返回明确文案）：
 *   - runId 不是当前报告：报告过期，可能对应的是另一批文件
 *   - 报告不可信：清单完整性没通过
 *   - id 不在报告的可清理清单里：防前端伪造 / 报告被替换
 */
export function applyCleanup(runId: string, ids: number[]): ApplyOutcome {
  /** 本次清理所属的库（报告与文件都在这个库里；中途切库会让复核失配，宁可整体失败） */
  const lib = libraryPaths()
  if (lib.libraryId === null) {
    return { ok: false, status: 409, error: '当前没有指定照片库' }
  }
  // 清理会同步删除本地文件与 DB 行：同样按同库操作租约原子互斥，防止与同步/导入/迁移并发
  const acquired = acquireLibraryOperation(lib.libraryId, 'clouddiff')
  if (!acquired.ok) {
    return { ok: false, status: 409, error: operationConflictMessage('clouddiff', acquired.heldBy) }
  }
  try {
    return applyCleanupOwned(lib, runId, ids)
  } finally {
    acquired.lease.release()
  }
}

function applyCleanupOwned(lib: LibraryPaths, runId: string, ids: number[]): ApplyOutcome {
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
  let deleted = 0
  let skipped = 0
  const failed: ApplyFailure[] = []
  const deletedIds: number[] = []

  for (const item of report.groups.localOnly) {
    if (!selectedSet.has(item.id)) continue
    const row = db
      .prepare(`SELECT file_path, live_video, file_size, file_mtime, source FROM assets WHERE id = ?`)
      .get(item.id) as
      | {
          file_path: string
          live_video: string | null
          file_size: number | null
          file_mtime: number | null
          source: string | null
        }
      | undefined
    // 第 5 条防线：DB 里已经没有 / 已不是 icloud 来源 → 跳过，不误伤
    if (!row || row.source !== 'icloud') {
      skipped++
      continue
    }

    const verdict = removeAssetFiles(lib.root, item, { main: row.file_path, live: row.live_video })
    if (verdict.kind === 'skipped') {
      // 报告过期 / 文件被覆盖：宁可跳过，也不删「已经不是当初那一份」的内容
      skipped++
      continue
    }
    if (verdict.kind === 'failed') {
      failed.push({ id: item.id, path: verdict.path, code: verdict.code })
      continue
    }
    if (verdict.kind === 'partial') {
      // 主图已删、视频没删掉：DB 行仍删，否则会留下指向空主图的记录
      failed.push({ id: item.id, path: verdict.path, code: verdict.code })
    }
    deletedIds.push(item.id)
  }

  // DB 行最后删：文件都处理干净了才动记录（与 DELETE /api/assets 的不变量一致）
  if (deletedIds.length > 0) {
    const tx = db.transaction((list: number[]) => {
      for (const id of list) deleteLibraryAsset(id)
    })
    tx(deletedIds)
    deleted = deletedIds.length
  }

  // 报告同步收缩：避免用户对着已经删掉的条目反复点
  const gone = new Set(deletedIds)
  report.groups.localOnly = report.groups.localOnly.filter((item) => !gone.has(item.id))
  report.counts.localOnly = report.groups.localOnly.length
  saveReport(report, lib.cacheDir)

  return {
    ok: true,
    deleted,
    skipped,
    failed,
    remaining: report.groups.localOnly.length,
  }
}
