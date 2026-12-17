/**
 * 删除照片库（阶段 3-7 从 routes/libraries.ts 抽出）
 *
 * 永远删除：meta.db 注册 + server/cache/lib<id>（缩略图 / library.db / stats / cookies）
 * 可选删除：PhotoLib/lib<id> 照片副本（removePhotos）—— 云端 iCloud 原片一律不动
 *
 * 删激活库时的时序是本文件最难的一段：必须在**任何 await 之前**把激活标记与
 * 运行时路径切到下一个库，否则异步删目录期间（可能几十秒）前端轮询 /api/stats
 * 会经 getDb() 在正在被删的目录里重建文件，Windows 上直接 EPERM、库只删一半。
 */
import { promises as fsp } from 'node:fs'
import path from 'node:path'
import { getCurrentLibrary, applyLibraryPaths, resetLibraryPaths } from '../context.js'
import { closeDb, closeDbFor, getDb } from '../db/index.js'
import {
  deleteLibrary,
  getLibraryById,
  listLibraries,
  setActiveLibrary,
  type LibraryRow,
} from '../db/libraries.js'
import { runScan, scanProgress } from '../scanner/index.js'
import { startWatcher } from '../scanner/watcher.js'
import { resetSyncState } from '../icloudpd/state.js'
import { resetCloudDiffState } from '../clouddiff/state.js'
import { resetMigrateState } from '../migrate/state.js'
import { clearPrecheck } from '../migrate/index.js'
import { clearActiveReport } from '../clouddiff/store.js'
import { createLogger } from '../core/logger.js'
import { prepareLibrarySwitch } from './switchFlow.js'

const log = createLogger('libraries')

export interface DeleteResult {
  status: number
  body: Record<string, unknown>
}

const ok = (body: Record<string, unknown>): DeleteResult => ({ status: 200, body })
const fail = (message: string): DeleteResult => ({ status: 500, body: { error: message } })

export async function deleteLibraryFlow(lib: LibraryRow, removePhotos: boolean): Promise<DeleteResult> {
  // 走到这里必然无运行中任务；删除后清全局同步状态残留
  resetSyncState()

  // 阶段 3.5-B：连接按库池化后，**被删库自己**的连接也必须显式关掉。
  // 以前池里只有「当前库」一个连接，删非激活库时它本来就没打开过，不关也没事；
  // 现在它可能正挂在池里（另一个用户刚浏览过），Windows 上会直接让 fsp.rm 报 EBUSY。
  // 放在任何 await 之前：一旦开始删目录，再关就来不及了。
  closeDbFor(path.join(lib.cache_dir, 'library.db'))

  const isActive = lib.active === 1
  /** 删除后要接管的库（删除前算好；无剩余库则为 null） */
  let next: LibraryRow | null = null

  // 删除激活库：先停认证/watcher / 清缩略图队列 / 关库 DB，避免删到打开的文件
  if (isActive) {
    prepareLibrarySwitch()
    // 对比报告与任务状态都绑定库：库被删/换掉后旧报告没有意义，留着只会指向不存在的资产
    clearActiveReport()
    resetCloudDiffState()
    // 迁移的预检结论与任务状态同样绑定当前库：换库后旧结论指向不存在的资产
    clearPrecheck()
    resetMigrateState()

    // R-02 修复（2026-10-28 竞态）：closeDb() 之后「当前库路径」仍指向被删库，
    // 而下面的 fsp.rm 是异步的（缓存目录可能有几万个缩略图，耗时数十秒），
    // 这期间事件循环会让出 —— 前端每 5 秒的 /api/stats 轮询就会经 getDb() 的
    // ensureOpen() 在这个「正在被删」的目录里重新 mkdir + 建 library.db，
    // Windows 上删除已打开文件 → EPERM → 接口 500，且库只删了一半。
    //
    // 因此在任何 await 之前先把激活标记与 config 指向「下一个库」；
    // 没有剩余库时指向默认无库路径。这样后续所有 DB 访问都落在安全的库上，
    // 被删目录里不会再有人重建文件。
    next = listLibraries().filter((l) => l.id !== lib.id)[0] ?? null
    if (next) {
      setActiveLibrary(next.id)
      applyLibraryPaths(next)
      // 目录删除可能要数秒；提前把扫描进度归到 next 并标成 scanning，避免期间
      // /api/stats 返回 idle 让前端退到 15 秒空闲轮询。真正扫描在目录删完后启动。
      scanProgress.libraryId = next.id
      scanProgress.source = 'switch'
      scanProgress.status = 'scanning'
      scanProgress.message = '正在检查照片库变化…'
      scanProgress.totalFiles = 0
      scanProgress.scannedFiles = 0
      scanProgress.assetsFound = 0
      scanProgress.assetsAdded = 0
      scanProgress.assetsChanged = false
      scanProgress.livePairs = 0
    } else {
      resetLibraryPaths()
    }
  }

  // 缓存目录（注册表记录 + 缩略图/DB/cookies）永远删。
  // 用异步 rm（libuv 线程池）而非 rmSync：大目录（缩略图可数十 GB）同步删除会阻塞事件循环，
  // 期间整个服务无响应（审查 P2）。
  // 删除失败也要把新库正常启动起来（否则服务处于「已切库但没监听」的半瘫状态），
  // 因此这里先捕获错误，收尾之后再决定返回码。
  //
  // maxRetries（2026-11-03）：Windows 上目录里有文件正被别的线程持有句柄时会 EPERM，
  // 而 fsp.rm 的默认 maxRetries 是 0 —— 一次失败直接抛，用户看到「删除库目录失败」
  // 却不知道重试一下就好。最现实的持有者就是仍在收尾的缩略图任务：删激活库时
  // prepareLibrarySwitch() 只把队列换代（clearThumbnailQueue），已经跑起来的
  // ≤8 个任务不会中断，sharp 写盘的毫秒级窗口可能正好和 rm 撞上。
  // 3 次线性退避（200 / 400 / 600ms，最坏多等 1.2 秒）足以吃掉这种瞬时占用。
  // 注意：只有 recursive:true 时这个选项才生效。
  const RM_RETRY = { maxRetries: 3, retryDelay: 200 } as const
  let deleteError: Error | null = null
  try {
    await fsp.rm(lib.cache_dir, { recursive: true, force: true, ...RM_RETRY })
    // 本地照片副本：仅勾选时删（云端原片不动）
    if (removePhotos) {
      await fsp.rm(lib.library_root, { recursive: true, force: true, ...RM_RETRY })
    } else {
      // 未勾选时：照片根若是建库预建的空目录（2026-10-28 起建库会预建），顺手清掉避免留空壳。
      // 用 rmdir（非递归）而不是 rm：目录里还有照片时必然抛 ENOTEMPTY，
      // 正好保证这条清理逻辑永远不会误删任何照片。
      try {
        await fsp.rmdir(lib.library_root)
      } catch {
        // 非空（有照片）或本就不存在 → 保持原样
      }
    }
    // 移除注册
    deleteLibrary(lib.id)
  } catch (err) {
    deleteError = err as Error
    log.error(`[libraries] 删除库目录失败（记录保留，可重试）: ${deleteError.message}`)
  }

  if (isActive) {
    if (next) {
      // 上下文已在删除前切好，这里只需打开连接并启动扫描/监听
      getDb()
      void runScan('switch', { allowSkipUnchanged: true }).catch((err) => {
        scanProgress.status = 'error'
        scanProgress.message = (err as Error).message
        log.error(`[libraries] 删除后切换扫描失败: ${(err as Error).message}`)
      })
      startWatcher()
      log.info(`[libraries] 已删除照片库 ${lib.name}，切换激活库: ${next.name}`)
      if (deleteError) return fail(`删除库目录失败：${deleteError.message}`)
      return ok({ activeId: next.id, remaining: listLibraries().length })
    }
    // 最后一个库：回到无库状态（config 路径已在删除前重置为默认，前端整页刷新 → 首次引导）
    log.info(`[libraries] 已删除最后一个照片库 ${lib.name}，回到无库状态`)
    if (deleteError) return fail(`删除库目录失败：${deleteError.message}`)
    return ok({ activeId: null, remaining: 0 })
  }

  if (deleteError) return fail(`删除库目录失败：${deleteError.message}`)
  log.info(`[libraries] 已删除照片库 ${lib.name}`)
  return ok({ activeId: getCurrentLibrary()?.id ?? null, remaining: listLibraries().length })
}
