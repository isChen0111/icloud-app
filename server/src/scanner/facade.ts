/**
 * 扫描/监听能力门面（业务层唯一入口）
 *
 * 业务模块（同步、导入、视频迁移、云端对齐、库生命周期、删除流程）只关心
 * 「现在要进入哪种监听模式 / 什么时候做收尾扫描」，不应该自己拼 watcher、
 * 增量登记泵与 scanner 的调用顺序。顺序一旦分散在各业务里，很容易出现：
 *   - 收尾时先 flush 再切回普通监听 → flush 期间新落位文件掉进监听空档；
 *   - 忘记切回普通监听 / 忘记恢复维护模式 → 该库后续再也不派发扫描；
 *   - 不同业务各自直接 startWatcher，模式互相覆盖。
 *
 * 所以这里把三种真实工作模式收成业务语义：
 *   1. 普通监听：`startLibraryWatch`（幂等；任何模式都原地切回普通监听）
 *   2. 落位采集会话：`startSettledRegistration`（同步/导入）
 *      进入采集 → 落位路径进增量登记泵 → finish 按固定顺序收尾：
 *      原地切回普通监听 → flush 增量登记 → dispose 泵 → 收尾完整扫描
 *   3. 维护模式作用域：`enterLibraryMaintenanceWatch`（视频迁移）
 *      原地进入维护模式 → 标记自身搬迁路径 → 退出时恢复普通监听
 *
 * 边界：本文件只做能力编排，不读业务状态、不写业务文案；底层仍由
 * `scanner/watcher.ts`、`scanner/registrationPump.ts`、`scanner/index.ts` 实现。
 * `core/layerBoundaries.test.ts` 守卫会拦住 scanner 之外的非测试代码绕过本门面
 * 直接 import `scanner/index.ts`、`scanner/reconcile.ts`、watcher 或 registrationPump。
 */
import { runWithLibrary, type LibraryPaths } from '../core/libraryRuntime.js'
import { disposeScanLibrary, runIncrementalRegister, runScan, type RunScanOptions } from './index.js'
import { deleteAssetById } from './reconcile.js'
import { createRegistrationPump } from './registrationPump.js'
import { disposeScanState, type ScanSource } from './state.js'
import {
  closeWatcher,
  markSelfMutations,
  markSelfUnlinks,
  startWatcher,
  stopAllWatchers,
  stopWatcher,
} from './watcher.js'

export { scanProgress } from './state.js'
export type { ScanSource } from './state.js'

/**
 * 删除单条资产记录：统一走扫描对账的删除入口，保证清理 FTS / 缩略图缓存 /
 * 指向它的重复标记这件不变量不会在业务调用点遗漏。
 */
export function deleteLibraryAsset(id: number, cacheDir?: string): void {
  deleteAssetById(id, cacheDir)
}

/** 删库时释放该库的扫描链与扫描状态（调用前由删库守卫确认该库无扫描在途） */
export function disposeLibraryScan(libraryId: number): void {
  disposeScanLibrary(libraryId)
  disposeScanState(libraryId)
}

/** 落位采集会话目前只服务两条事件驱动登记链路（同步下载 / 本机或上传导入） */
export type SettledRegistrationSource = 'sync' | 'import'

function withinLibrary<T>(lib: LibraryPaths, fn: () => T): T {
  return runWithLibrary(lib, fn)
}

/* ============ 普通监听与扫描 ============ */

/** 启动/确保该库处于普通监听模式（已监听则原地切回普通，幂等，不重建底层句柄） */
export function startLibraryWatch(lib: LibraryPaths): void {
  withinLibrary(lib, () => startWatcher(lib))
}

/** 停止该库监听（删库前第一道释放；调用返回后旧事件立即失效） */
export function stopLibraryWatch(lib: LibraryPaths): void {
  stopWatcher(lib)
}

/** 关闭并移除该库监听会话（删库用：等待底层句柄关闭，避免占用目录） */
export function closeLibraryWatch(lib: LibraryPaths): Promise<void> {
  return closeWatcher(lib)
}

/** 停止所有库监听（进程收尾用） */
export function stopAllLibraryWatches(): void {
  stopAllWatchers()
}

/** 登记「这批路径是我自己删的」（删除接口在 unlink 前调用，供监听吞掉自删事件） */
export function markLibrarySelfUnlinks(
  lib: LibraryPaths,
  paths: readonly (string | null | undefined)[],
): void {
  withinLibrary(lib, () => markSelfUnlinks(paths))
}

/** 以指定库作用域执行一次完整扫描 */
export function runLibraryScan(
  lib: LibraryPaths,
  source: Exclude<ScanSource, 'idle'> = 'manual',
  options: RunScanOptions = {},
): Promise<void> {
  return withinLibrary(lib, () => runScan(source, options))
}

/* ============ 维护模式作用域（视频迁移） ============ */

export interface MaintenanceWatchScope {
  /** 登记自身搬迁的源/目标路径，TTL 内忽略它们触发的监听事件 */
  markSelfMutations(paths: readonly (string | null | undefined)[]): void
  /** 退出维护模式并恢复普通监听（幂等；必须放在 finally 里） */
  exit(): void
}

/**
 * 原地进入维护模式：监听句柄常驻、不派发扫描，外部变化累积到退出后补扫。
 * 返回作用域对象，调用方用 try/finally 保证退出。
 */
export function enterLibraryMaintenanceWatch(lib: LibraryPaths): MaintenanceWatchScope {
  withinLibrary(lib, () => startWatcher(lib, { deferScans: true }))
  let exited = false
  return {
    markSelfMutations(paths) {
      withinLibrary(lib, () => markSelfMutations(paths))
    },
    exit() {
      if (exited) return
      exited = true
      startLibraryWatch(lib)
    },
  }
}

/* ============ 落位采集会话（同步/导入） ============ */

export interface SettledRegistrationOptions {
  /** 采集模式下不进待稳定池的路径过滤（如导入自己的目标根） */
  ignorePath?: (absPath: string) => boolean
  /** 落稳路径进入登记泵前的过滤（保留回调过滤能力，兼容导入排除自身目标根） */
  filterSettledPaths?: (absPaths: string[]) => string[]
  /** 合并窗口，默认沿用 registrationPump 的 150ms */
  coalesceMs?: number
  /** 单批增量登记失败回调；不抛错，收尾完整扫描负责兜底 */
  onError?: (err: unknown) => void
}

export interface SettledRegistrationSession {
  /** 把已落位的路径放入增量登记泵（同步由监听回调塞入，导入由归置回调塞入） */
  push(paths: readonly string[]): void
  /**
   * 收尾：按固定顺序「切回普通监听 → flush 增量登记 → 销毁泵 → 完整扫描」，
   * 扫描期间的新事件由普通监听累积 dirty 并在扫描后自动补扫。
   */
  finish(scanSource?: SettledRegistrationSource): Promise<void>
  /** 任务被销毁/接管时丢弃未投递路径（可重复调用；不改变监听模式） */
  dispose(): void
}

/**
 * 开启一个落位采集会话：监听常驻原地切到采集模式，不触发整库扫描，
 * 写完稳定的媒体路径交给增量登记泵按短窗口合批、单飞登记。
 */
export function startSettledRegistration(
  lib: LibraryPaths,
  source: SettledRegistrationSource,
  options: SettledRegistrationOptions = {},
): SettledRegistrationSession {
  const pump = createRegistrationPump(
    (batch) =>
      withinLibrary(lib, async () => {
        await runIncrementalRegister(source, batch)
      }),
    {
      ...(options.coalesceMs !== undefined ? { coalesceMs: options.coalesceMs } : {}),
      ...(options.onError ? { onError: options.onError } : {}),
    },
  )
  const filterSettled = options.filterSettledPaths ?? ((paths: string[]) => paths)

  try {
    withinLibrary(lib, () =>
      startWatcher(lib, {
        onSettledFiles: (absPaths) => {
          const accepted = filterSettled(absPaths)
          if (accepted.length > 0) pump.push(accepted)
        },
        ...(options.ignorePath ? { ignorePath: options.ignorePath } : {}),
      }),
    )
  } catch (err) {
    // 进入采集模式失败时不留悬空泵，异常继续上抛给调用方走原有错误处理
    pump.dispose()
    throw err
  }

  let finished = false
  return {
    push(paths) {
      pump.push(paths)
    },
    async finish(scanSource: SettledRegistrationSource = source) {
      if (finished) return
      finished = true
      // 顺序不能换：先切回普通监听覆盖收尾窗口，再把泵里剩余路径登记完，最后全量兜底扫描
      startLibraryWatch(lib)
      try {
        await pump.flush()
      } finally {
        pump.dispose()
      }
      await runLibraryScan(lib, scanSource)
    },
    dispose() {
      pump.dispose()
    },
  }
}
