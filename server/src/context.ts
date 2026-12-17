/**
 * 当前执行上下文的库行 + 目录初始化
 *
 * 多库架构下没有「全局激活库」：谁能操作哪个库由请求路径/查询参数解析后绑定到
 * AsyncLocalStorage 作用域（见 core/libraryRuntime.ts）。这里只做两件事：
 *   1. 读当前作用域对应的注册表行（作用域外调用会抛 LIBRARY_SCOPE_MISSING；作用域内没有关联库时返回 null）；
 *   2. 确保该库目录存在（懒初始化，幂等）。
 */
import { libraryPaths } from './core/libraryRuntime.js'
import type { LibraryRow } from './db/libraries.js'
import {
  ensureDirs,
  getLibraryById,
  libraryIcloudDir,
  libraryImportDir,
} from './db/libraries.js'
import { createLogger } from './core/logger.js'

const log = createLogger('context')

/** 当前作用域绑定的库行；作用域内没有关联库（libraryId=null）或库已被删除时返回 null（不回落到任何全局激活库） */
export function getCurrentLibrary(): LibraryRow | null {
  const id = libraryPaths().libraryId
  if (id === null) return null
  return getLibraryById(id)
}

/**
 * 确保库目录存在（幂等，失败只记日志）。
 * 建库时已预建；这里再兜一层，覆盖旧版本建的库或目录被手动删掉的情况。
 */
export function ensureLibraryDirs(lib: LibraryRow): void {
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