/**
 * 目录热监听（多库运行时：2026-12-17 按库重构）
 *
 * 旧实现全模块只有一份 watcher/scheduler/generation，切库必须 stop 旧库再 start 新库。
 * 现在每个库懒启动自己的监听会话，互不影响；关闭/删除某个库只释放该库的 watcher。
 *
 * 每个会话仍做三件事：
 *   ① 事件防抖合并：拷一批照片触发的事件合并成一次扫描；
 *   ② 扫描互斥：同一库扫描进行中时延后补一次；
 *   ③ 忽略初始事件：启动时目录里已存在的文件不触发（由首轮增量扫描负责）。
 *
 * 平台策略：
 *   - Windows / macOS：Node 原生递归 `fs.watch({ recursive: true })`
 *   - Linux 及原生监听创建失败：chokidar 兜底
 * 原生监听没有 awaitWriteFinish，因此每个会话自己维护「待稳定文件」轮询 stat。
 */
import fs from 'node:fs'
import path from 'node:path'
import type Database from 'better-sqlite3'
import chokidar from 'chokidar'
import { config } from '../config.js'
import { getDb } from '../db/index.js'
import { isScanBusy, runScan, waitForScanIdle } from './index.js'
import { manifestKey } from './manifest.js'
import { createLogger } from '../core/logger.js'
import { mediaKindOf } from '../core/mediaTypes.js'
import { libraryPaths, runWithLibrary, type LibraryPaths } from '../core/libraryRuntime.js'
import { WatcherScheduler, throttleWait } from './watcherScheduler.js'

export { throttleWait }

/**
 * watcher 运行模式：
 *   - 普通模式（默认）：写入稳定后 markDirty，按防抖/最小间隔派发一轮完整 `runScan`；
 *   - 落位采集模式（`onSettledFiles`）：不触发整库扫描，只把写完稳定的**媒体文件绝对路径**
 *     交给回调（同步下载期间交给增量登记泵）；删除/目录事件忽略，收尾全量扫描兜底；
 *   - 维护模式（`deferScans`）：迁移等自身批量 rename 期间保持监听常驻，不派发扫描；
 *     通过 `markSelfMutations` 屏蔽自身搬迁路径，其他外部事件只累积 deferred dirty，
 *     退出维护模式时恢复普通监听并补扫一轮。这样全程不会出现 stop/start 的监听盲窗口。
 */
export interface WatcherOptions {
  onSettledFiles?: (absPaths: string[]) => void
  /** 采集模式下的路径过滤（如导入自己写入的目标根）：命中路径不进入待稳定池、不回调 */
  ignorePath?: (absPath: string) => boolean
  /** 维护模式：保持监听句柄与事件识别，但不派发扫描，把外部事件累计到退出后补扫（采集模式优先） */
  deferScans?: boolean
}

const log = createLogger('watcher')

type WatcherKind = 'native' | 'chokidar'

interface WatcherHandle {
  kind: WatcherKind
  close: () => void | Promise<void>
}

/** 原生监听的写入稳定等待参数（对应 chokidar 的 awaitWriteFinish） */
const WRITE_STABILITY_MS = 2000
const SETTLE_POLL_MS = 500

interface PendingWrite {
  size: number | null
  mtimeMs: number | null
  /** 最近一次看到变化（事件或 stat 发现 size/mtime 改变）的时刻 */
  lastChangedAt: number
}

const SELF_UNLINK_TTL_MS = 30_000
const SELF_MUTATION_TTL_MS = 30_000

/** 全局代数计数器：每个会话 start/stop 都递增，旧回调凭代数失效 */
let generationCounter = 0

function sessionKeyOf(lib: LibraryPaths): string {
  return lib.libraryId !== null ? `id:${lib.libraryId}` : `path:${lib.dbPath}`
}

/** 当前平台是否支持 Node 原生递归 `fs.watch`（导出供测试与诊断） */
export function supportsNativeRecursiveWatch(platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32' || platform === 'darwin'
}

/**
 * 路径归一化（自删白名单比对用）
 * Windows 上盘符/大小写/尾部分隔符可能不同写法，统一 resolve + 小写后再当键。
 */
export function normalizeWatchPath(p: string): string {
  return path.resolve(p).toLowerCase()
}

/**
 * 从白名单里消费一个路径：命中则计数 -1（减到 0 删键）并返回 true。
 * 抽成纯函数便于直接测试「命中 / 不命中 / 多次标记」三种情形。
 */
export function consumeSelfUnlink(map: Map<string, number>, absPath: string): boolean {
  const key = normalizeWatchPath(absPath)
  const left = map.get(key)
  if (left === undefined) return false
  if (left <= 1) map.delete(key)
  else map.set(key, left - 1)
  return true
}

/**
 * 排除规则：
 * 1. 隐藏文件/目录（. 开头），如 .DS_Store、系统临时文件；
 * 2. 缓存产物（stats.json / library.db / thumbs / tmp / cookies 等）；
 * 3. 原子写的中间文件（`*.part`）。
 * 刻意不按扩展名过滤（chokidar 对目录也调用 ignored，按扩展名会误杀 icloud/import 目录）。
 */
export function isIgnored(p: string): boolean {
  const base = path.basename(p)
  if (base.startsWith('.')) return true
  if (base === 'stats.json' || base === 'library.db' || base === 'cookies') return true
  if (base.endsWith('.db-wal') || base.endsWith('.db-shm')) return true
  if (base.endsWith('.part')) return true
  if (base === 'thumbs' || base === 'tmp' || base === 'blur') return true
  return false
}

/** 原生递归监听拿到相对路径，对每一段套用 isIgnored */
export function isIgnoredRelativePath(relPath: string): boolean {
  const parts = relPath
    .replace(/\\/g, '/')
    .split('/')
    .filter((part) => part !== '' && part !== '.')
  if (parts.length === 0) return false
  return parts.some((part) => isIgnored(part))
}

/**
 * 判断文件 stat 与扫描清单里已登记的签名是否一致。
 * mtime 与 collectMediaFiles 同口径（Math.trunc），否则小数点精度会让命中率变低。
 */
export function manifestSignatureMatches(
  row: { size: number; mtime_ms: number } | undefined | null,
  stat: { size: number; mtimeMs: number },
): boolean {
  return !!row && row.size === stat.size && row.mtime_ms === Math.trunc(stat.mtimeMs)
}

/**
 * Windows 上生成缩略图会读取源文件并更新 LastAccessTime，fs.watch 把这上报为 `change`，
 * 但文件内容签名（size + mtime）没有变化。若与扫描清单一致，说明只是只读访问，无需重扫。
 *
 * 清单缺失、路径越界、数据库未就绪或查询异常一律返回 false（保守触发扫描，不漏真实变化）。
 * 导出供单测直接钉住签名口径与路径归一化。
 */
export function isReadOnlyAccessEvent(
  db: Pick<Database.Database, 'prepare'>,
  root: string,
  absPath: string,
  stat: { size: number; mtimeMs: number },
): boolean {
  try {
    const rel = path.relative(root, absPath)
    if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return false
    const row = db
      .prepare(`SELECT size, mtime_ms FROM media_manifest WHERE rel_path = ?`)
      .get(manifestKey(rel)) as { size: number; mtime_ms: number } | undefined
    return manifestSignatureMatches(row, stat)
  } catch {
    return false
  }
}

/**
 * 单个照片库的监听会话。
 * 所有与监听相关的状态（句柄、调度器、代数、自删白名单、待稳定写入）都归属于会话实例，
 * 不再有跨库共享的可变模块变量。
 */
class WatcherSession {
  gen = 0
  active = false
  handle: WatcherHandle | null = null
  closingPromise: Promise<void> | null = null
  scheduler: WatcherScheduler | null = null
  /** 非 null 表示落位采集模式：稳定文件路径走这里，不再 markDirty 派发全库扫描 */
  private collectSink: ((absPaths: string[]) => void) | null = null
  /** 仅采集模式生效的路径过滤（普通模式恒为 null） */
  private ignorePath: ((absPath: string) => boolean) | null = null
  /** 维护模式：自身批量搬迁期间只记录外部 dirty，不派发扫描 */
  private maintenance = false
  /** 维护模式期间是否出现过外部变更（退出维护模式后补扫一轮） */
  private deferredDirty = false
  private readonly selfUnlinks = new Map<string, number>()
  private selfUnlinkTimer: NodeJS.Timeout | null = null
  /** 自身搬迁（rename 的源/目标）路径：TTL 内忽略其 add/change/unlink，避免迁移触发整库扫描 */
  private readonly selfMutations = new Map<string, number>()
  private selfMutationTimer: NodeJS.Timeout | null = null
  private readonly pendingWrites = new Map<string, PendingWrite>()
  private settleTimer: NodeJS.Timeout | null = null

  constructor(
    readonly key: string,
    readonly lib: LibraryPaths,
  ) {}

  /** 登记「这批路径是我自己删的」（删除接口在 unlink 前调用，传绝对路径） */
  markSelfUnlinks(paths: readonly (string | null | undefined)[]): void {
    let marked = 0
    for (const p of paths) {
      if (!p) continue
      const key = normalizeWatchPath(p)
      this.selfUnlinks.set(key, (this.selfUnlinks.get(key) ?? 0) + 1)
      marked++
    }
    if (marked === 0) return
    if (this.selfUnlinkTimer) clearTimeout(this.selfUnlinkTimer)
    this.selfUnlinkTimer = setTimeout(() => {
      this.selfUnlinkTimer = null
      this.selfUnlinks.clear()
    }, SELF_UNLINK_TTL_MS)
    this.selfUnlinkTimer.unref?.()
  }

  clearSelfUnlinks(): void {
    if (this.selfUnlinkTimer) {
      clearTimeout(this.selfUnlinkTimer)
      this.selfUnlinkTimer = null
    }
    this.selfUnlinks.clear()
  }

  selfUnlinkCount(): number {
    return this.selfUnlinks.size
  }

  /** 登记「这批路径是我自己搬的」（迁移 rename 前调用，源路径与目标路径都要登记） */
  markSelfMutations(paths: readonly (string | null | undefined)[]): void {
    let marked = 0
    for (const p of paths) {
      if (!p) continue
      const key = normalizeWatchPath(p)
      this.selfMutations.set(key, (this.selfMutations.get(key) ?? 0) + 1)
      marked++
    }
    if (marked === 0) return
    if (this.selfMutationTimer) clearTimeout(this.selfMutationTimer)
    this.selfMutationTimer = setTimeout(() => {
      this.selfMutationTimer = null
      this.selfMutations.clear()
    }, SELF_MUTATION_TTL_MS)
    this.selfMutationTimer.unref?.()
  }

  clearSelfMutations(): void {
    if (this.selfMutationTimer) {
      clearTimeout(this.selfMutationTimer)
      this.selfMutationTimer = null
    }
    this.selfMutations.clear()
  }

  private isSelfMutation(absPath: string): boolean {
    return this.selfMutations.has(normalizeWatchPath(absPath))
  }

  selfMutationCount(): number {
    return this.selfMutations.size
  }

  isMaintenance(): boolean {
    return this.maintenance
  }

  hasDeferredDirty(): boolean {
    return this.deferredDirty
  }

  private clearPendingWrites(): void {
    if (this.settleTimer) {
      clearTimeout(this.settleTimer)
      this.settleTimer = null
    }
    this.pendingWrites.clear()
  }

  private scheduleSettlePoll(gen: number): void {
    if (this.settleTimer) return
    this.settleTimer = setTimeout(() => {
      this.settleTimer = null
      this.pollPendingWrites(gen)
    }, SETTLE_POLL_MS)
    this.settleTimer.unref?.()
  }

  private isModeIgnored(absPath: string): boolean {
    return this.ignorePath !== null && this.ignorePath(absPath)
  }

  private addPendingWrite(gen: number, absPath: string): void {
    if (gen !== this.gen || !this.active) return
    if (this.isModeIgnored(absPath) || this.isSelfMutation(absPath)) return
    const existing = this.pendingWrites.get(absPath)
    if (existing) {
      existing.lastChangedAt = Date.now()
    } else {
      this.pendingWrites.set(absPath, { size: null, mtimeMs: null, lastChangedAt: Date.now() })
    }
    this.scheduleSettlePoll(gen)
  }

  private isReadOnlyAccess(absPath: string, st: fs.Stats): boolean {
    return runWithLibrary(this.lib, () => {
      try {
        return isReadOnlyAccessEvent(getDb(), this.lib.root, absPath, st)
      } catch {
        return false
      }
    })
  }

  /** 落位采集模式：把稳定下来的媒体文件路径交给回调（非媒体/目录直接丢掉） */
  private emitCollected(gen: number, absPaths: string[]): void {
    if (gen !== this.gen || !this.active) return
    const sink = this.collectSink
    if (!sink) return
    const media = absPaths.filter((p) => mediaKindOf(p) !== null)
    if (media.length === 0) return
    try {
      sink(media)
    } catch (err) {
      log.warn(
        `[watcher] 落位回调失败（收尾全量扫描兜底）: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  /** 轮询待稳定文件：大小和 mtime 连续 WRITE_STABILITY_MS 不变才算写完 */
  private pollPendingWrites(gen: number): void {
    if (gen !== this.gen || !this.active || this.pendingWrites.size === 0) return
    const entries = [...this.pendingWrites.entries()]
    void Promise.all(
      entries.map(async ([absPath, state]) => {
        try {
          const st = await fs.promises.stat(absPath)
          return { absPath, state, st }
        } catch {
          return { absPath, state, st: null }
        }
      }),
    )
      .then((results) => {
        if (gen !== this.gen || !this.active) return
        const now = Date.now()
        let settledOrGone = false
        const settledFiles: string[] = []
        let ignoredReadOnly = 0
        for (const { absPath, state, st } of results) {
          if (!this.pendingWrites.has(absPath)) continue
          if (this.isModeIgnored(absPath) || this.isSelfMutation(absPath)) {
            this.pendingWrites.delete(absPath)
            continue
          }
          if (!st) {
            this.pendingWrites.delete(absPath)
            if (!this.collectSink && !consumeSelfUnlink(this.selfUnlinks, absPath)) settledOrGone = true
            continue
          }
          if (st.isDirectory()) {
            this.pendingWrites.delete(absPath)
            // 维护模式只关心文件级外部变化：Windows 写文件时也会给父目录发 change，
            // 目录事件不应让迁移的延迟补扫误报；外部文件变化会有独立文件事件。
            if (!this.collectSink && !this.maintenance) settledOrGone = true
            continue
          }
          if (state.size === st.size && state.mtimeMs === st.mtimeMs) {
            if (now - state.lastChangedAt >= WRITE_STABILITY_MS) {
              this.pendingWrites.delete(absPath)
              if (this.isReadOnlyAccess(absPath, st)) ignoredReadOnly++
              else if (this.collectSink) settledFiles.push(absPath)
              else settledOrGone = true
            }
          } else {
            state.size = st.size
            state.mtimeMs = st.mtimeMs
            state.lastChangedAt = now
          }
        }
        if (ignoredReadOnly > 0) {
          log.debug(
            `[watcher] 忽略 ${ignoredReadOnly} 个仅访问时间变化的事件（库 ${this.lib.libraryId ?? '?'}）`,
          )
        }
        if (settledFiles.length > 0) this.emitCollected(gen, settledFiles)
        if (settledOrGone) this.markDirty(gen, 'file-settled')
        if (this.pendingWrites.size > 0) this.scheduleSettlePoll(gen)
      })
      .catch((err: unknown) => {
        if (gen !== this.gen || !this.active) return
        if (this.collectSink) {
          log.warn(
            `[watcher] 落位采集等待写入稳定出错，交给收尾全量扫描兜底: ${err instanceof Error ? err.message : String(err)}`,
          )
        } else {
          log.warn(
            `[watcher] 等待写入稳定时出错，退回触发扫描: ${err instanceof Error ? err.message : String(err)}`,
          )
        }
        this.pendingWrites.clear()
        if (!this.collectSink) this.markDirty(gen, 'settle-error')
      })
  }

  private markDirty(gen: number, reason: string): void {
    if (gen !== this.gen || !this.active) return
    if (this.maintenance) {
      this.deferredDirty = true
      return
    }
    this.scheduler?.markDirty(reason)
  }

  private handleNativeEvent(
    gen: number,
    root: string,
    eventType: string,
    filename: string | Buffer | null,
  ): void {
    if (gen !== this.gen || !this.active) return
    if (!filename) {
      if (!this.collectSink) this.markDirty(gen, 'no-filename')
      return
    }
    const raw = filename.toString()
    const rel = path.isAbsolute(raw) ? path.relative(root, raw) : raw
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      if (!this.collectSink) this.markDirty(gen, 'invalid-path')
      return
    }
    if (isIgnoredRelativePath(rel)) return
    const absPath = path.resolve(root, rel)
    if (this.isModeIgnored(absPath) || this.isSelfMutation(absPath)) return

    if (eventType === 'change') {
      this.addPendingWrite(gen, absPath)
      return
    }

    fs.promises.stat(absPath).then(
      (st) => {
        if (gen !== this.gen || !this.active) return
        if (st.isDirectory()) {
          // 维护模式只关心文件级外部变化：迁移自身 mkdir 新目录不应触发延迟补扫；
          // 外部往新目录里放文件会产生文件事件，不会漏。
          if (!this.collectSink && !this.maintenance) this.markDirty(gen, 'directory')
        } else {
          this.addPendingWrite(gen, absPath)
        }
      },
      () => {
        if (gen !== this.gen || !this.active) return
        // 采集模式不做删除对账（收尾全量扫描负责）；也不消费自删白名单
        if (this.collectSink) return
        if (consumeSelfUnlink(this.selfUnlinks, absPath)) return
        this.markDirty(gen, 'unlink')
      },
    )
  }

  private startNativeWatcher(gen: number, root: string): WatcherHandle | null {
    try {
      const native = fs.watch(root, { recursive: true, persistent: true }, (eventType, filename) => {
        this.handleNativeEvent(gen, root, eventType, filename)
      })
      native.on('error', (err: Error) => {
        if (gen !== this.gen || !this.active) return
        if (this.collectSink) {
          log.error(`[watcher] 原生监听错误（落位采集可能漏事件，收尾全量扫描兜底）: ${err.message}`)
        } else {
          log.error(`[watcher] 原生监听错误，触发一次扫描兜底: ${err.message}`)
          this.markDirty(gen, 'watch-error')
        }
      })
      return {
        kind: 'native',
        close: () => {
          try {
            native.close()
          } catch {
            // 已关闭
          }
        },
      }
    } catch (err) {
      log.warn(
        `[watcher] 原生递归监听创建失败，退回 chokidar: ${err instanceof Error ? err.message : String(err)}`,
      )
      return null
    }
  }

  private handleChokidarChange(gen: number, root: string, filePath: string): void {
    if (gen !== this.gen || !this.active) return
    const absPath = path.resolve(root, filePath)
    if (this.isModeIgnored(absPath) || this.isSelfMutation(absPath)) return
    fs.promises.stat(absPath).then(
      (st) => {
        if (gen !== this.gen || !this.active) return
        if (st.isDirectory()) return
        if (this.isReadOnlyAccess(absPath, st)) {
          log.debug(`[watcher] 忽略仅访问时间变化的事件（库 ${this.lib.libraryId ?? '?'}）: ${absPath}`)
          return
        }
        if (this.collectSink) this.emitCollected(gen, [absPath])
        else this.markDirty(gen, 'chokidar-event')
      },
      () => {
        if (gen !== this.gen || !this.active) return
        if (this.collectSink) return
        this.markDirty(gen, 'chokidar-event')
      },
    )
  }

  private startChokidarWatcher(gen: number, root: string): WatcherHandle | null {
    try {
      const w = chokidar.watch(root, {
        ignoreInitial: true,
        awaitWriteFinish: { stabilityThreshold: WRITE_STABILITY_MS, pollInterval: 100 },
        ignored: isIgnored,
      })
      const onAddEvent = (p: string): void => {
        const abs = path.resolve(root, p)
        if (this.isModeIgnored(abs) || this.isSelfMutation(abs)) return
        if (this.collectSink) this.handleChokidarChange(gen, root, p)
        else this.markDirty(gen, 'chokidar-event')
      }
      const onUnlinkEvent = (p: string): void => {
        const abs = path.resolve(root, p)
        if (this.isModeIgnored(abs) || this.isSelfMutation(abs)) return
        if (this.collectSink) return
        if (consumeSelfUnlink(this.selfUnlinks, p)) return
        this.markDirty(gen, 'unlink')
      }
      w.on('add', onAddEvent)
      w.on('change', (p: string) => this.handleChokidarChange(gen, root, p))
      w.on('unlink', onUnlinkEvent)
      w.on('unlinkDir', onUnlinkEvent)
      w.on('error', (err: unknown) => {
        log.error('[watcher] 监听错误:', err instanceof Error ? err.message : String(err))
      })
      return {
        kind: 'chokidar',
        close: () =>
          w.close().catch((err: unknown) => {
            log.error('[watcher] 关闭失败:', err instanceof Error ? err.message : String(err))
          }),
      }
    } catch (err) {
      log.error('[watcher] chokidar 监听创建失败:', err instanceof Error ? err.message : String(err))
      return null
    }
  }

  /** 创建普通模式的事件派发调度器；采集模式下不创建（返回 null） */
  private createScheduler(gen: number): WatcherScheduler {
    return new WatcherScheduler({
      minIntervalMs: () => config.scanMinIntervalMs,
      isScanBusy: () => runWithLibrary(this.lib, isScanBusy),
      waitForScanIdle: () => runWithLibrary(this.lib, waitForScanIdle),
      dispatch: async (info) => {
        if (gen !== this.gen || !this.active) return
        const startedAt = Date.now()
        log.info(
          `[watcher] 派发扫描（库 ${this.lib.libraryId ?? '?'}）：合并 ${info.events} 个事件（${info.reasons.join('+') || 'unknown'}${info.followUp ? '，扫描后补扫' : ''}）`,
        )
        try {
          await runWithLibrary(this.lib, () => runScan('watcher', { allowSkipUnchanged: true }))
          if (gen === this.gen && this.active) {
            log.info(`[watcher] 扫描完成（耗时 ${Date.now() - startedAt}ms）`)
          }
        } catch (err) {
          if (gen === this.gen && this.active) {
            log.error(`[watcher] 同步失败: ${err instanceof Error ? err.message : String(err)}`)
          }
        }
      },
      onError: (err) => {
        log.error(`[watcher] 调度失败: ${err instanceof Error ? err.message : String(err)}`)
      },
    })
  }

  /**
   * 启动热监听：
   *   - 未监听时创建底层句柄；
   *   - 已监听且同模式幂等（采集模式可更新回调）；
   *   - 已监听但模式不同时**原地切换**：保留底层句柄、代数与待稳定文件池，
   *     只替换调度器 / 采集回调，避免收尾切模式时出现监听盲窗口。
   */
  start(options: WatcherOptions = {}): void {
    const collectSink = options.onSettledFiles ?? null
    const ignorePath = collectSink ? (options.ignorePath ?? null) : null
    const maintenance = collectSink ? false : options.deferScans === true
    if (this.active) {
      const currentMode = this.collectSink ? 'collect' : this.maintenance ? 'maintenance' : 'normal'
      const desiredMode = collectSink ? 'collect' : maintenance ? 'maintenance' : 'normal'
      if (currentMode === desiredMode) {
        if (collectSink) {
          this.collectSink = collectSink
          this.ignorePath = ignorePath
        }
        return
      }
      // 原地切模式：不 stop、不递增 gen、不换取 handle
      if (desiredMode === 'collect') {
        this.scheduler?.dispose()
        this.scheduler = null
        this.maintenance = false
        this.deferredDirty = false
      } else if (desiredMode === 'maintenance') {
        // 进入维护模式前若已有待派发/扫描中的 dirty，转存到退出后补扫，不丢失外部变更
        if (this.scheduler?.snapshot().dirty) this.deferredDirty = true
        this.scheduler?.dispose()
        this.scheduler = null
        this.maintenance = true
      } else {
        this.maintenance = false
        this.scheduler = this.createScheduler(this.gen)
        if (this.deferredDirty) {
          this.deferredDirty = false
          this.scheduler.markDirty('maintenance-exit')
        }
      }
      this.collectSink = collectSink
      this.ignorePath = ignorePath
      const modeText =
        desiredMode === 'collect'
          ? '落位采集（只做增量登记）'
          : desiredMode === 'maintenance'
            ? '维护模式（保持监听，延迟补扫）'
            : '事件派发扫描'
      log.info(`[watcher] 监听模式原地切换为${modeText}（保持现有监听句柄，库 ${this.lib.libraryId ?? '?'}）`)
      return
    }
    this.collectSink = collectSink
    this.ignorePath = ignorePath
    this.maintenance = maintenance
    this.deferredDirty = false
    this.active = true
    const gen = ++generationCounter
    this.gen = gen
    const root = this.lib.root
    this.scheduler = collectSink || maintenance ? null : this.createScheduler(gen)

    const launch = (): void => {
      if (gen !== this.gen || !this.active) return
      let handle: WatcherHandle | null = null
      if (supportsNativeRecursiveWatch()) {
        handle = this.startNativeWatcher(gen, root)
      }
      if (!handle) {
        handle = this.startChokidarWatcher(gen, root)
      }
      if (!handle) {
        this.scheduler?.dispose()
        this.scheduler = null
        this.active = false
        return
      }
      this.handle = handle
      const modeText = this.collectSink
        ? '落位采集模式，只做增量登记'
        : this.maintenance
          ? '维护模式，仅记录外部变更并延迟补扫'
          : '原生递归'
      log.info(
        handle.kind === 'native'
          ? `[watcher] 已开始监听照片库（${modeText}，库 ${this.lib.libraryId ?? '?'}）: ${root}`
          : `[watcher] 已开始监听照片库（chokidar，${modeText}，库 ${this.lib.libraryId ?? '?'}）: ${root}`,
      )
    }

    if (this.closingPromise) {
      const wait = this.closingPromise
      this.closingPromise = null
      void wait.then(launch, launch)
    } else {
      launch()
    }
  }

  /**
   * 停止热监听（删库 / 退出前调用）
   * 代数递增、定时器清理、白名单清空都是同步的，调用返回后旧事件立即失效。
   */
  stop(): void {
    this.gen = ++generationCounter
    this.active = false
    this.collectSink = null
    this.ignorePath = null
    this.maintenance = false
    this.deferredDirty = false
    this.scheduler?.dispose()
    this.scheduler = null
    this.clearPendingWrites()
    this.clearSelfUnlinks()
    this.clearSelfMutations()
    const w = this.handle
    this.handle = null
    if (!w) return
    const result = w.close()
    if (result && typeof (result as Promise<void>).then === 'function') {
      this.closingPromise = Promise.resolve(result).catch(() => undefined)
    } else {
      this.closingPromise = null
    }
  }
}

/** 每库一个监听会话（按库键索引；stop 后保留会话以等待异步 close） */
const sessions = new Map<string, WatcherSession>()

function sessionFor(lib: LibraryPaths): WatcherSession {
  const key = sessionKeyOf(lib)
  let session = sessions.get(key)
  if (!session) {
    session = new WatcherSession(key, lib)
    sessions.set(key, session)
  }
  return session
}

/** 启动当前（或指定）库的热监听；每库独立、同模式幂等；可传落位采集模式选项 */
export function startWatcher(lib: LibraryPaths = libraryPaths(), options?: WatcherOptions): void {
  sessionFor(lib).start(options)
}

/** 停止当前（或指定）库的热监听；只影响该库 */
export function stopWatcher(lib: LibraryPaths = libraryPaths()): void {
  const session = sessions.get(sessionKeyOf(lib))
  session?.stop()
}

/**
 * 彻底关闭并移除指定库的监听会话（删库用）：
 * 等待底层 handle.close() 完成后返回，并等待扫描链退出，避免 Windows 上目录仍被占用。
 */
export async function closeWatcher(lib: LibraryPaths): Promise<void> {
  const key = sessionKeyOf(lib)
  const session = sessions.get(key)
  if (!session) return
  session.stop()
  const closing = session.closingPromise
  if (closing) await closing
  sessions.delete(key)
}

/** 停止所有库的热监听（进程退出/测试清理用） */
export function stopAllWatchers(): void {
  for (const session of sessions.values()) session.stop()
}

/** 指定库是否正在监听（诊断用） */
export function isWatcherActive(lib: LibraryPaths = libraryPaths()): boolean {
  return sessions.get(sessionKeyOf(lib))?.active === true
}

/** 当前库监听会话的代数（测试用；stop 必须递增） */
export function currentWatcherGeneration(lib: LibraryPaths = libraryPaths()): number {
  return sessions.get(sessionKeyOf(lib))?.gen ?? 0
}

/** 登记「这批路径是我自己删的」（作用于当前请求/任务所属库） */
export function markSelfUnlinks(paths: readonly (string | null | undefined)[]): void {
  sessionFor(libraryPaths()).markSelfUnlinks(paths)
}

/** 登记「这批路径是我自己搬的」（迁移 rename 的源路径与目标路径，TTL 内忽略其事件） */
export function markSelfMutations(paths: readonly (string | null | undefined)[]): void {
  sessionFor(libraryPaths()).markSelfMutations(paths)
}

/** 当前库白名单条目数（供测试与诊断） */
export function selfUnlinkCount(lib: LibraryPaths = libraryPaths()): number {
  return sessions.get(sessionKeyOf(lib))?.selfUnlinkCount() ?? 0
}

/** 当前库自身搬迁白名单条目数（供测试与诊断） */
export function selfMutationCount(lib: LibraryPaths = libraryPaths()): number {
  return sessions.get(sessionKeyOf(lib))?.selfMutationCount() ?? 0
}

/** 指定库当前是否处于维护模式（保持监听但不派发扫描） */
export function isWatcherMaintenance(lib: LibraryPaths = libraryPaths()): boolean {
  return sessions.get(sessionKeyOf(lib))?.isMaintenance() === true
}

/** 指定库维护模式期间是否累积了待补扫的外部变更（测试与诊断） */
export function hasWatcherDeferredDirty(lib: LibraryPaths = libraryPaths()): boolean {
  return sessions.get(sessionKeyOf(lib))?.hasDeferredDirty() === true
}

/** 测试清理：关闭并移除全部会话（避免测试之间残留定时器/监听） */
export function resetWatchersForTest(): void {
  for (const session of sessions.values()) {
    session.stop()
  }
  sessions.clear()
}
