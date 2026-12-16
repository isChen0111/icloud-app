/**
 * 目录热监听（P2+-1）
 *
 * 用平台目录通知监听照片库目录树，手动拷入/删除/重命名文件时自动触发一次
 * 全量同步（runScan）。同步本身是幂等增量，所以监听器只需做三件事：
 *   ① 事件防抖合并：拷一批照片会触发几十上百个事件，合并成一次扫描
 *   ② 扫描互斥：同步已在跑时延后补一次，避免并发全量扫描
 *   ③ 忽略初始事件：启动时目录里已存在的文件不触发（由启动同步负责）
 *
 * 平台策略：
 *   - Windows / macOS：Node 原生递归 `fs.watch({ recursive: true })`
 *     （底层分别是 ReadDirectoryChangesW / FSEvents）。只监听根目录，不会像
 *     chokidar 那样给每个文件、每个目录都建一个系统监听；万级照片库切库时
 *     建立监听只需毫秒级，而不是几十秒。
 *   - Linux 及原生监听创建失败：保留 chokidar 兜底。Node 22/24 在 Linux 上
 *     不支持 `fs.watch({ recursive: true })`，底层 inotify 需要按目录建监听。
 *
 * 原生监听没有 chokidar 的 awaitWriteFinish，所以这里自己维护「待稳定文件」：
 * 收到文件变化事件后轮询 stat，大小和 mtime 连续约 2 秒不变才触发防抖扫描，
 * 避免拷到一半的大视频被提前扫描。
 */
import fs from 'node:fs'
import path from 'node:path'
import chokidar from 'chokidar'
import { config } from '../config.js'
import { runScan, scanProgress } from './index.js'
import { createLogger } from '../core/logger.js'
import { libraryPaths } from '../core/libraryRuntime.js'

const log = createLogger('watcher')

type WatcherKind = 'native' | 'chokidar'

interface WatcherHandle {
  kind: WatcherKind
  close: () => void | Promise<void>
}

/** chokidar 实例（非 Windows / 原生监听失败时的兜底） */
let watcher: WatcherHandle | null = null
/**
 * 当前是否已经有监听会话（包含等待旧 chokidar 关闭的过渡期）。
 * 用它而不是只判断 `watcher`：chokidar 的 close 是异步的，过渡期内连续
 * startWatcher 不能重复开新会话。
 */
let watcherSessionActive = false
/** 上一次 chokidar 关闭的 Promise：下次 startWatcher 要等它完成后再建新监听 */
let closingPromise: Promise<void> | null = null

/** 事件防抖定时器：1.5s 内合并连续文件事件 */
let debounceTimer: NodeJS.Timeout | null = null
/** 扫描互斥重试定时器：扫描中时延后补一次 */
let retryTimer: NodeJS.Timeout | null = null
/** 最小触发间隔的等待定时器（距上次派发不足间隔时用它补齐） */
let throttleTimer: NodeJS.Timeout | null = null
/** 本会话最近一次派发 watcher 扫描的时刻（`Date.now()`，0 = 本会话还没派发过） */
let lastScanDispatchAt = 0

/** 是否有"未消费"的变更（扫描期间又来新事件时置 true，扫描结束后再排一次） */
let dirty = false

/**
 * 监听会话代数（R-11）
 *
 * 切库时可能出现的时序：
 *   stopWatcher() → 旧 watcher 的回调仍进了事件循环 → scheduleScan()
 *   → 1.5s 后 runScan()  ← 而它读到的是**新库**的路径（已被 applyLibrary 换掉）
 *
 * 每次 start/stop 都递增代数，回调注册时捕获当时的代数，执行时对不上即丢弃。
 */
let watcherGeneration = 0

/** 当前监听会话代数（导出供测试固定「stop 必须递增」这一约束） */
export function currentWatcherGeneration(): number {
  return watcherGeneration
}

/** 当前平台是否支持 Node 原生递归 `fs.watch`（导出供测试与诊断） */
export function supportsNativeRecursiveWatch(platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32' || platform === 'darwin'
}

/**
 * 距离「允许派发下一次 watcher 扫描」还要等多久（毫秒，0 = 立刻可以）。
 *
 * 导出为纯函数是为了能直接钉住语义（真实定时器测不动：2s 稳定等待 +
 * 1.5s 防抖 + 全库扫描，单测只能靠 sleep 撞运气）。
 */
export function throttleWait(now: number, lastDispatchAt: number, minIntervalMs: number): number {
  if (minIntervalMs <= 0 || lastDispatchAt <= 0) return 0
  return Math.max(0, minIntervalMs - (now - lastDispatchAt))
}

/**
 * 路径归一化（自删白名单比对用）
 *
 * 监听上报的是绝对路径，与本机 `path.join(root, rel)` 的结果平时一字不差；
 * 但 Windows 上盘符/大小写/尾部分隔符都可能出现不同写法，所以统一 resolve + 小写
 * 后再当键。实测（临时目录 + 含空格子目录）归一后完全一致。
 */
export function normalizeWatchPath(p: string): string {
  return path.resolve(p).toLowerCase()
}

/**
 * 从白名单里消费一个路径：命中则计数 -1（减到 0 删键）并返回 true。
 *
 * 抽成纯函数是为了能直接钉住「命中/不命中/多次标记」三种情形——真 watcher 测不动
 * （异步事件 + 防抖 + 全库扫描）。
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
 * 自删白名单：删除接口自己 unlink 的那些路径，其删除事件不该再触发一轮全库扫描。
 *
 * 依据：`/api/assets/delete` 在同一个请求里删了文件 + DB 行 + FTS + 缩略图，
 * 返回时库与 DB 已经一致；紧随其后那轮扫描必然「新增 0 / 孤儿 0」，纯空转
 * （约 10s，期间还 409 拦掉删照片/切库/删库）。删 5 张就是 5 轮空转。
 *
 * 只吞「路径在名单里且文件已经不存在」的删除事件；文件仍存在（外部又写回同名文件）
 * 时照常触发扫描。`add` / `change` 与任何未命中一律照旧触发扫描。
 *
 * **失败方向是安全的**：标记没匹配上、事件没来、TTL 过期都退化成旧行为（多扫一轮），
 * 不会因为漏吞而漏扫。
 */
const SELF_UNLINK_TTL_MS = 30_000
const selfUnlinks = new Map<string, number>()
let selfUnlinkTimer: NodeJS.Timeout | null = null

/** 登记「这批路径是我自己删的」（删除接口在 unlink 前调用，传绝对路径） */
export function markSelfUnlinks(paths: readonly (string | null | undefined)[]): void {
  let marked = 0
  for (const p of paths) {
    if (!p) continue
    const key = normalizeWatchPath(p)
    selfUnlinks.set(key, (selfUnlinks.get(key) ?? 0) + 1)
    marked++
  }
  if (marked === 0) return
  if (selfUnlinkTimer) clearTimeout(selfUnlinkTimer)
  selfUnlinkTimer = setTimeout(() => {
    selfUnlinkTimer = null
    selfUnlinks.clear()
  }, SELF_UNLINK_TTL_MS)
  // 定时器不该吊住进程退出
  selfUnlinkTimer.unref?.()
}

/** 清空白名单（换库/停监听）：跨库的路径没有意义，也避免停太久后误吞同路径事件 */
function clearSelfUnlinks(): void {
  if (selfUnlinkTimer) {
    clearTimeout(selfUnlinkTimer)
    selfUnlinkTimer = null
  }
  selfUnlinks.clear()
}

/** 当前白名单条目数（供测试与诊断，不对外承诺语义） */
export function selfUnlinkCount(): number {
  return selfUnlinks.size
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

/** 原生监听待稳定文件：absPath → 最近一次观察到的签名 */
const pendingWrites = new Map<string, PendingWrite>()
let settleTimer: NodeJS.Timeout | null = null

function clearPendingWrites(): void {
  if (settleTimer) {
    clearTimeout(settleTimer)
    settleTimer = null
  }
  pendingWrites.clear()
}

function scheduleSettlePoll(gen: number): void {
  if (settleTimer) return
  settleTimer = setTimeout(() => {
    settleTimer = null
    pollPendingWrites(gen)
  }, SETTLE_POLL_MS)
  settleTimer.unref?.()
}

function addPendingWrite(gen: number, absPath: string): void {
  if (gen !== watcherGeneration) return
  const existing = pendingWrites.get(absPath)
  if (existing) {
    existing.lastChangedAt = Date.now()
  } else {
    pendingWrites.set(absPath, { size: null, mtimeMs: null, lastChangedAt: Date.now() })
  }
  scheduleSettlePoll(gen)
}

/**
 * 轮询待稳定文件：大小和 mtime 连续 WRITE_STABILITY_MS 不变才算写完。
 * 只有待稳定文件才做 stat，稳态下不会遍历/扫描整个库。
 */
function pollPendingWrites(gen: number): void {
  if (gen !== watcherGeneration || pendingWrites.size === 0) return
  const entries = [...pendingWrites.entries()]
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
      if (gen !== watcherGeneration) return
      const now = Date.now()
      let settledOrGone = false
      for (const { absPath, state, st } of results) {
        // 等待 stat 期间可能又收到新事件更新/移除了这一项
        if (!pendingWrites.has(absPath)) continue
        if (!st) {
          pendingWrites.delete(absPath)
          // 稳定等待中文件消失：应用自删命中就吞掉，否则请求扫描对账
          if (!consumeSelfUnlink(selfUnlinks, absPath)) settledOrGone = true
          continue
        }
        if (st.isDirectory()) {
          pendingWrites.delete(absPath)
          settledOrGone = true
          continue
        }
        if (state.size === st.size && state.mtimeMs === st.mtimeMs) {
          if (now - state.lastChangedAt >= WRITE_STABILITY_MS) {
            pendingWrites.delete(absPath)
            settledOrGone = true
          }
        } else {
          state.size = st.size
          state.mtimeMs = st.mtimeMs
          state.lastChangedAt = now
        }
      }
      if (settledOrGone) scheduleScan(gen)
      if (pendingWrites.size > 0) scheduleSettlePoll(gen)
    })
    .catch((err: unknown) => {
      if (gen !== watcherGeneration) return
      log.warn(
        `[watcher] 等待写入稳定时出错，退回触发扫描: ${err instanceof Error ? err.message : String(err)}`,
      )
      pendingWrites.clear()
      scheduleScan(gen)
    })
}

/** 原生递归监听事件入口 */
function handleNativeEvent(
  gen: number,
  root: string,
  eventType: string,
  filename: string | Buffer | null,
): void {
  if (gen !== watcherGeneration) return
  if (!filename) {
    // Windows 在通知缓冲区溢出等情况下可能不给文件名：保守触发一次对账
    scheduleScan(gen)
    return
  }
  const raw = filename.toString()
  const rel = path.isAbsolute(raw) ? path.relative(root, raw) : raw
  // 路径异常（越出库根）无法定位，直接触发扫描兜底
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    scheduleScan(gen)
    return
  }
  if (isIgnoredRelativePath(rel)) return
  const absPath = path.resolve(root, rel)

  if (eventType === 'change') {
    addPendingWrite(gen, absPath)
    return
  }

  // rename：创建、删除、移动都会走这里；用 stat 区分文件/目录/已消失
  fs.promises.stat(absPath).then(
    (st) => {
      if (gen !== watcherGeneration) return
      if (st.isDirectory()) {
        scheduleScan(gen)
      } else {
        addPendingWrite(gen, absPath)
      }
    },
    () => {
      if (gen !== watcherGeneration) return
      // 文件已经不存在：应用自己删除的吞掉，其余（外部删除/移走）触发对账
      if (consumeSelfUnlink(selfUnlinks, absPath)) return
      scheduleScan(gen)
    },
  )
}

/** 创建原生递归监听；失败返回 null，由调用方回退 chokidar */
function startNativeWatcher(gen: number, root: string): WatcherHandle | null {
  try {
    const native = fs.watch(root, { recursive: true, persistent: true }, (eventType, filename) => {
      handleNativeEvent(gen, root, eventType, filename)
    })
    native.on('error', (err: Error) => {
      if (gen !== watcherGeneration) return
      log.error(`[watcher] 原生监听错误，触发一次扫描兜底: ${err.message}`)
      scheduleScan(gen)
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

/** 事件到达：重置防抖窗口（gen = 注册该监听器时的会话代数） */
function scheduleScan(gen: number): void {
  if (gen !== watcherGeneration) return // 会话已结束：迟到事件直接丢弃
  dirty = true
  if (debounceTimer) clearTimeout(debounceTimer)
  debounceTimer = setTimeout(() => {
    debounceTimer = null
    fireScan(gen)
  }, 1500)
}

/**
 * 真正派发扫描。三道闸门按顺序：会话代数 → 扫描互斥 → 最小间隔。
 */
function fireScan(gen: number): void {
  if (gen !== watcherGeneration) return // 等待期间被 stopWatcher 了
  if (scanProgress.status === 'scanning') {
    // 扫描正在跑：2s 后再检查（此时 dirty 仍为 true）
    if (!retryTimer) {
      retryTimer = setTimeout(() => {
        retryTimer = null
        fireScan(gen)
      }, 2000)
    }
    return
  }
  // 最小触发间隔：下载/拷贝密集时事件会一波接一波，光靠防抖只能合并「静默前」的
  // 那一波，持续写入会让扫描一轮接一轮连着跑（每轮都是全库遍历 + stat）。这里给
  // 一个下限，闸门只作用于 watcher 自己派发的扫描，手动/导入扫描不受影响。
  const wait = throttleWait(Date.now(), lastScanDispatchAt, config.scanMinIntervalMs)
  if (wait > 0) {
    if (!throttleTimer) {
      throttleTimer = setTimeout(() => {
        throttleTimer = null
        fireScan(gen)
      }, wait)
    }
    return
  }
  dirty = false
  lastScanDispatchAt = Date.now()
  void runScan('watcher').catch((err) => {
    log.error('[watcher] 同步失败:', (err as Error).message)
  })
}

/**
 * 排除规则：
 * 1. 隐藏文件/目录（. 开头），如 .DS_Store、系统临时文件；
 * 2. 缓存产物（stats.json / library.db / thumbs / tmp / cookies 等）。
 *    当照片库根与缓存目录重合时（如测试库 cache 与 library 同一目录），
 *    缓存写入会自触发扫描形成死循环；显式排除后，只有真实照片文件变化才触发扫描；
 * 3. 原子写的中间文件（`*.part`，见 import/fsImport 的 copyAtomically）。
 *    这类文件每个会产生 add + rename 两个事件；下载节奏稀疏时无所谓，但本地导入
 *    每秒能落几百个，逐个文件轮询会带来大量不必要的 stat。
 *
 * 刻意**不按扩展名过滤**：chokidar 的 `ignored` 对目录也会调用，按扩展名判定会把
 * `icloud` / `import` 这类无扩展名目录整个忽略掉，目录内的事件就全丢了。walkDir
 * 本来就按扩展名过滤，多余事件只是多一次防抖，代价远小于误杀目录。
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

/**
 * 原生递归监听拿到的是相对路径（如 `.hidden/a.jpg`、`thumbs/1.jpg`），
 * 需要对路径中的每一段都套用 `isIgnored`：只要某一段是隐藏目录或缓存目录，
 * 整个子树的事件都忽略。
 */
export function isIgnoredRelativePath(relPath: string): boolean {
  const parts = relPath
    .replace(/\\/g, '/')
    .split('/')
    .filter((part) => part !== '' && part !== '.')
  if (parts.length === 0) return false
  return parts.some((part) => isIgnored(part))
}

/** chokidar 兜底启动（Linux 或 Windows/macOS 原生监听创建失败时） */
function startChokidarWatcher(gen: number, root: string): WatcherHandle | null {
  try {
    const w = chokidar.watch(root, {
      // 启动时不触发已有文件（启动同步已处理），只监听此后变化
      ignoreInitial: true,
      // 文件写入稳定（2s 无变化）才视为"完成"，避免读到拷贝一半的文件。
      awaitWriteFinish: { stabilityThreshold: WRITE_STABILITY_MS, pollInterval: 100 },
      // 忽略隐藏文件 + 缓存产物（见 isIgnored）
      ignored: isIgnored,
    })

    // 任一文件事件（新增/变化/删除/目录删除）都触发防抖同步
    // 事件回调统一带上本会话代数：stopWatcher 之后到达的回调会被 scheduleScan 丢弃
    const onFsEvent = (): void => scheduleScan(gen)
    /**
     * 删除事件单独一条路：命中自删白名单的直接吞掉。
     *
     * 只有 unlink 的两个事件走这里——`add` / `change` 永远要扫（那才是"有新东西进来"）。
     * 白名单没命中说明是用户/外部程序删的，照旧派发扫描。
     */
    const onUnlinkEvent = (p: string): void => {
      if (consumeSelfUnlink(selfUnlinks, p)) return
      scheduleScan(gen)
    }
    w.on('add', onFsEvent)
    w.on('change', onFsEvent)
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

/** 启动热监听（幂等：重复调用只起一个 watcher） */
export function startWatcher(): void {
  if (watcherSessionActive) return
  watcherSessionActive = true
  const gen = ++watcherGeneration
  /** 监听目标：启动这一刻的激活库（切库必须 stop + start，路径不能中途变） */
  const root = libraryPaths().root

  const launch = (): void => {
    if (gen !== watcherGeneration) return
    let handle: WatcherHandle | null = null
    if (supportsNativeRecursiveWatch()) {
      handle = startNativeWatcher(gen, root)
    }
    if (!handle) {
      handle = startChokidarWatcher(gen, root)
    }
    if (!handle) {
      watcherSessionActive = false
      return
    }
    watcher = handle
    log.info(
      handle.kind === 'native'
        ? `[watcher] 已开始监听照片库（原生递归）: ${root}`
        : `[watcher] 已开始监听照片库: ${root}`,
    )
  }

  if (closingPromise) {
    const wait = closingPromise
    closingPromise = null
    void wait.then(launch, launch)
  } else {
    launch()
  }
}

/**
 * 停止热监听（切库 / 删库 / 导入与迁移暂停 / 退出前调用）
 *
 * 代数递增、定时器清理、白名单清空都是同步的，调用返回后旧事件立即失效。
 * 原生监听 close 同步释放；chokidar 的 close 是异步的，记到 closingPromise，
 * 下次 startWatcher 会等它完成后再启动，避免快速切库时新旧监听重叠。
 */
export function stopWatcher(): void {
  // 先作废代数：此后所有已排队的回调（含防抖/重试/稳定检查定时器）都会被判为过期
  watcherGeneration++
  watcherSessionActive = false
  if (debounceTimer) {
    clearTimeout(debounceTimer)
    debounceTimer = null
  }
  if (retryTimer) {
    clearTimeout(retryTimer)
    retryTimer = null
  }
  if (throttleTimer) {
    clearTimeout(throttleTimer)
    throttleTimer = null
  }
  clearPendingWrites()
  // 闸门是「会话内」的约束：换库/重开会话不该继承上一个库的派发时刻
  lastScanDispatchAt = 0
  dirty = false
  clearSelfUnlinks()
  const w = watcher
  watcher = null
  if (!w) return
  const result = w.close()
  if (result && typeof (result as Promise<void>).then === 'function') {
    closingPromise = Promise.resolve(result).catch(() => undefined)
  } else {
    closingPromise = null
  }
}
