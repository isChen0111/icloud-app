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
import { applyLibrary, resetLibrary } from './core/libraryRuntime.js'
import type { LibraryRow } from './db/libraries.js'
import { ensureDirs, getActiveLibrary, libraryIcloudDir, libraryImportDir } from './db/libraries.js'
import { createLogger } from './core/logger.js'

const log = createLogger('context')

/**
 * 当前激活库（实时读 meta.db 的 active 标记）。
 * 注意：不缓存内存快照——认证状态（auth_status）、库信息变更后立即反映到 stats/路由，
 *       避免出现「meta.db 已更新但接口返回旧值」的不一致。
 */
export function getCurrentLibrary(): LibraryRow | null {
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
