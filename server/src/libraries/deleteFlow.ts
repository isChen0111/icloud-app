/**
 * 删除照片库（多库运行时，2026-12-17 重构）
 *
 * 永远删除：meta.db 注册 + 数据根 cache/lib<id>（缩略图 / library.db / stats / cookies）
 * 可选删除：PhotoLib/lib<id> 照片副本（removePhotos）—— 云端 iCloud 原片一律不动
 *
 * 与旧实现的核心区别：
 *   - 没有「激活库」与「删 current 先切下一个」的全局切库动作；
 *   - 只释放被删库自己的运行时资源：独立 watcher、扫描链、缩略图队列/账本、
 *     同步/导入/对比/迁移任务状态与运行时、认证会话、DB 连接、内存缓存；
 *   - 删除期间通过 libraryLifecycle 的 deleting 标记拒绝该库的新请求（独占语义），
 *     避免异步删目录期间别的浏览器把文件/DB 重新建回来（Windows EBUSY）；
 *   - 删除完不需要给其他库做任何扫尾。
 */
import { promises as fsp } from 'node:fs'
import path from 'node:path'
import { closeDbFor } from '../db/index.js'
import { invalidateDataVersionCache } from '../db/dataVersion.js'
import { clearDuplicateReviewCache } from '../assets/duplicates.js'
import { deleteLibrary, listLibraries, type LibraryRow } from '../db/libraries.js'
import { libraryPathsOf, runWithLibrary } from '../core/libraryRuntime.js'
import { closeLibraryWatch, stopLibraryWatch } from '../scanner/facade.js'
import { disposeScanLibrary } from '../scanner/index.js'
import { disposeScanState } from '../scanner/state.js'
import {
  clearThumbnailQueue,
  disposeThumbnailLedger,
  waitForLibraryThumbnailIdle,
} from '../pipeline/queue.js'
import { disposeSyncRuntime } from '../icloudpd/sync.js'
import { disposeSyncState } from '../icloudpd/state.js'
import { disposeImportState, requestImportCancel } from '../import/state.js'
import { disposeCloudDiffState } from '../clouddiff/state.js'
import { clearActiveReport } from '../clouddiff/store.js'
import { cancelInventory } from '../clouddiff/inventory.js'
import { disposeMigrateState } from '../migrate/state.js'
import { disposeVerdictStore } from '../migrate/verdicts.js'
import { cancelCloudDelete } from '../icloudpd/cloudDelete.js'
import { stopAuthForLibrary } from '../icloudpd/auth.js'
import { assertIdle } from '../core/jobs.js'
import {
  beginLibraryDeletion,
  endLibraryDeletion,
  forgetLibraryActivation,
} from '../core/libraryLifecycle.js'
import { createLogger } from '../core/logger.js'

const log = createLogger('libraries')

export interface DeleteResult {
  status: number
  body: Record<string, unknown>
}

const ok = (body: Record<string, unknown>): DeleteResult => ({ status: 200, body })
const fail = (message: string): DeleteResult => ({ status: 500, body: { error: message } })

export async function deleteLibraryFlow(lib: LibraryRow, removePhotos: boolean): Promise<DeleteResult> {
  const paths = libraryPathsOf(lib)

  return runWithLibrary(paths, async () => {
    // 防御性守卫：路由层已判过一次；直接调用本函数（测试/脚本）也必须保证没有任务在写该库
    const busy = assertIdle('delete', { nameOf: (id) => (id === lib.id ? lib.name : null) })
    if (busy) return { status: 409, body: { error: busy } }

    beginLibraryDeletion(lib.id)
    try {
      // ① 停止该库专用任务与外部进程
      stopAuthForLibrary(lib.id)
      cancelInventory(lib.id)
      cancelCloudDelete(lib.id)
      // 取消导入（guard 正常已挡住；兜底避免测试直调留下子任务写盘）
      requestImportCancel()

      // ② 先停 watcher（同步失效事件），取消排队缩略图并等在途缩略图结束，
      //    再关 DB 连接、等待 watcher 异步 close。
      //    为什么必须先等在途缩略图：运行中的 ensureThumbnail 会读库、写 thumbs 目录，
      //    它不归 assertIdle 的长任务守卫管；若不等就关库/rm，Windows 上可能 EBUSY/ENOTEMPTY，
      //    或目录删完后任务又把缓存目录建回来。只等本库，不拖累其他库。
      stopLibraryWatch(paths)
      clearThumbnailQueue(lib.id)
      await waitForLibraryThumbnailIdle(lib.id)
      closeDbFor(paths.dbPath)
      invalidateDataVersionCache(paths.dbPath)
      clearDuplicateReviewCache(paths.dbPath)
      await closeLibraryWatch(paths)

      // ③ 清理该库任务队列与内存状态（按 libraryId，不影响任何其他库）
      disposeThumbnailLedger(lib.id)
      disposeScanLibrary(lib.id)
      clearActiveReport(lib.cache_dir)
      disposeSyncRuntime(lib.id)
      disposeSyncState(lib.id)
      disposeScanState(lib.id)
      disposeImportState(lib.id)
      disposeCloudDiffState(lib.id)
      disposeMigrateState(lib.id)
      disposeVerdictStore(lib.id)
      forgetLibraryActivation(lib.id)

      // ④ 删除磁盘目录（缓存永远删；照片根可选）。Windows 上文件可能被短暂占用：
      //    fsp.rm maxRetries 3 次线性退避；目录删除失败保留注册记录供用户重试。
      const RM_RETRY = { maxRetries: 3, retryDelay: 200 } as const
      let deleteError: Error | null = null
      try {
        await fsp.rm(lib.cache_dir, { recursive: true, force: true, ...RM_RETRY })
        if (removePhotos) {
          await fsp.rm(lib.library_root, { recursive: true, force: true, ...RM_RETRY })
        } else {
          // 未勾选时：照片根若是建库预建的空目录，顺手清掉；非空必然 ENOTEMPTY，不会误删照片
          try {
            await fsp.rmdir(lib.library_root)
          } catch {
            // 非空（有照片）或本就不存在 → 保持原样
          }
        }
        deleteLibrary(lib.id)
        log.info(`[libraries] 已删除照片库 ${lib.name} (id=${lib.id}, removePhotos=${removePhotos})`)
      } catch (err) {
        deleteError = err as Error
        log.error(`[libraries] 删除库目录失败（记录保留，可重试）: ${deleteError.message}`)
      }

      if (deleteError) return fail(`删除库目录失败：${deleteError.message}`)
      return ok({ ok: true, removedId: lib.id, remaining: listLibraries().length })
    } finally {
      endLibraryDeletion(lib.id)
    }
  })
}
