/**
 * 激活库上下文（P0 单活跃库模型）
 *
 * 策略：启动/切库时调用 `core/libraryRuntime.ts` 的 applyLibrary()，把「当前库」整体换掉。
 * 现有 scanner / watcher / pipeline / routes 通过 `config.*` 的投影或 `libraryPaths()` 取路径，
 * 因此零改动自动跟随激活库——这一步是阶段 3-5 把投影拆掉之前的过渡形态。
 *
 * 切换时序（对应架构文档 §3.2.2）：
 *   停旧库 watcher → 关闭旧库 DB 连接 → 覆写 config → 启动新库 watcher → 触发新库增量扫描。
 * 任务队列为全局单队列（P1 才带 library_id），P0 保持单库上下文、切库前任务清空。
 */
import { applyLibrary, libraryPaths, resetLibrary } from './core/libraryRuntime.js'
import type { LibraryRow } from './db/libraries.js'
import {
  ensureDirs,
  getActiveLibrary,
  getLibraryById,
  libraryIcloudDir,
  libraryImportDir,
} from './db/libraries.js'
import { createLogger } from './core/logger.js'

const log = createLogger('context')

/**
 * 当前「可见」的库（阶段 3.5-B 起按请求作用域解析）。
 *
 * 不在请求内（后台任务、启动、CLI）时，作用域为空 → 读模块挂载库，行为与以前一致。
 * 在请求内则返回该请求解析出的库——A 看库 1、B 看库 2，各自拿到自己的那一行。
 *
 * 为什么仍回落 getActiveLibrary()：无作用域时 `libraryPaths().libraryId` 为 null
 * （例如刚删完最后一个库），此时返回 null 才是对的；但启动早期的一小段窗口里
 * 路径还没挂上而 meta.db 已有激活库，回落一次能让 stats/thumb 少一次 404。
 */
export function getCurrentLibrary(): LibraryRow | null {
  const id = libraryPaths().libraryId
  if (id !== null) {
    const scoped = getLibraryById(id)
    if (scoped) return scoped
  }
  return getActiveLibrary()
}

/**
 * 把「当前库」切到这一行（阶段 3-3 起写的是 LibraryRuntime，不再是三个全局 config 字段；
 * 现有模块仍通过 `config.*` 的投影或 `libraryPaths()` 读到同一份值）。
 */
export function applyLibraryPaths(lib: LibraryRow): void {
  applyLibrary(lib)
  // 补齐库目录（2026-10-28 三层 → 2026-10-30 加 icloud/import 两子目录）：建库时已预建，
  // 这里再兜一层——本版本之前建的库、或目录被手动删掉的情况，在启动/切库时即可恢复，
  // 避免设置中心展示的「目录/缓存/会话」实际并不存在。幂等，失败只记日志。
  const failed = ensureDirs([
    lib.library_root,
    libraryIcloudDir(lib.library_root),
    libraryImportDir(lib.library_root),
    lib.cache_dir,
    lib.cookie_dir,
  ])
  for (const dir of failed) {
    log.warn(`[context] 库目录创建失败 ${dir}（同步时 icloudpd 会再次尝试创建）`)
  }
}

/** 重置为默认路径（删除最后一个照片库后回到无库状态；前端整页刷新走首次引导） */
export function resetLibraryPaths(): void {
  resetLibrary()
}
