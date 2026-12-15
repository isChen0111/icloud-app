/**
 * 可写数据根（2026-12-16，绿色离线包第 1 步）
 *
 * 为什么要有「数据根」这一层：
 * 开发时数据（`server/cache/`、`PhotoLib/`）跟着仓库走，解压到哪就写到哪，够用。
 * 但给别人用的解压即用包放进 `C:\Program Files` 之类的只读目录时，程序一启动就要写
 * meta.db，立刻 `SQLITE_CANTOPEN`。所以打包版允许用程序根下的 `data-dir.txt`
 * 把「数据」整体挪到可写位置（默认 `%LOCALAPPDATA%\iCloudPhoto`，由启动器首次运行时写入）。
 *
 * 与 2026-11-01 移除的 PHOTO_LIBRARY / CACHE_DIR / DB_PATH / META_DB_PATH 的区别：
 * 那次否决的是**把单项路径拆开用环境变量覆盖**（注册表在一处、库文件在另一处 → 半迁移）；
 * 这里是一个**整体数据根**，cache 与 PhotoLib 同进同出、全有或全无，不会分叉。
 * 已有库的路径仍以 meta.db 里存的绝对路径为准，本文件只决定「新的数据放哪」。
 *
 * 优先级：`<程序根>/data-dir.txt`（首个非空、非 `#` 注释行）> 开发默认（项目根内）。
 * 注意：本模块在模块加载时读一次文件，必须在任何模块读 `config` 之前定型（它是叶子模块，满足）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { projectRoot } from './projectRoot.js'

/** 数据目录配置文件：放在程序根（与 启动.bat 同级） */
export const DATA_DIR_FILE = 'data-dir.txt'

export interface DataRoot {
  /** 显式配置的数据根（`data-dir.txt` 指定）；未配置时为 null（开发默认，数据分散在项目根内的 server/cache 与 PhotoLib） */
  dir: string | null
  /** 缓存根：meta.db、各库 lib<id>/（library.db、缩略图、cookies）都在这下面 */
  cacheDir: string
  /** 照片库根：各库 lib<id>/（icloud/、import/）建在这下面 */
  photoLibDir: string
  /** true = 由 data-dir.txt 指定；false = 开发默认（项目根内） */
  configured: boolean
}

/**
 * 解析数据根（可传入项目目录，便于单测）。
 *
 * 文件格式很宽松：一行一个路径（只看第一行有效内容），支持 `#` 注释、空行、
 * UTF-8 BOM、CRLF；相对路径按项目目录解析。读不到/空文件一律回落开发默认。
 */
export function resolveDataRoot(projectDir: string = projectRoot): DataRoot {
  let configuredDir: string | null = null
  try {
    const raw = fs.readFileSync(path.join(projectDir, DATA_DIR_FILE), 'utf8')
    const line = raw
      .replace(/^\uFEFF/, '')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .find((s) => s.length > 0 && !s.startsWith('#'))
    if (line) configuredDir = path.resolve(projectDir, line)
  } catch {
    // 文件不存在或不可读 = 未配置，走开发默认（不在这里报错；不可写由启动器/启动自检给提示）
  }

  if (configuredDir) {
    return {
      dir: configuredDir,
      cacheDir: path.join(configuredDir, 'cache'),
      photoLibDir: path.join(configuredDir, 'PhotoLib'),
      configured: true,
    }
  }

  return {
    dir: null,
    cacheDir: path.join(projectDir, 'server', 'cache'),
    photoLibDir: path.join(projectDir, 'PhotoLib'),
    configured: false,
  }
}

/** 进程级数据根（模块加载时定型一次） */
export const dataRoot: DataRoot = resolveDataRoot()
