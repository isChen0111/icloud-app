/**
 * 可写数据根（2026-12-16 引入，2026-12-21 统一默认布局）
 *
 * 为什么要有「数据根」这一层：
 * 应用运行时的可写数据（照片库、缓存、数据库、日志）统一放在一个数据根下：
 *   <数据根>/PhotoLib/  照片库原件
 *   <数据根>/cache/     meta.db、各库 library.db、缩略图、cookies
 *   <数据根>/logs/      文件日志（绿色包启动器落盘用）
 *
 * 数据根来源：
 *   1. `<程序根>/data-dir.txt`（首个非空、非 `#` 注释行；相对路径按程序根解析）；
 *   2. 未配置时默认 `<程序根>/data`。
 * 两种来源产出的目录结构完全一致，不再把 PhotoLib 放项目根、cache 放 server 下。
 *
 * 为什么需要数据根：
 * 解压即用的包放进 `C:\Program Files` 之类的只读目录时，程序一启动就要写 meta.db，
 * 会立刻 `SQLITE_CANTOPEN`。data-dir.txt 可把全部可写数据整体挪到可写位置；
 * 源码开发默认则落在项目内的 `data/`，便于统一 gitignore 与备份。
 *
 * 与 2026-11-01 移除的 PHOTO_LIBRARY / CACHE_DIR / DB_PATH / META_DB_PATH 的区别：
 * 那次否决的是**把单项路径拆开用环境变量覆盖**（注册表在一处、库文件在另一处 → 半迁移）；
 * 这里是一个**整体数据根**，cache、PhotoLib、logs 同进同出，不会分叉。
 * 已有库的路径仍以 meta.db 里存的绝对路径为准，本文件只决定「新的数据放哪」。
 *
 * 注意：本模块在模块加载时读一次 data-dir.txt，必须在任何模块读 `config` 之前定型（它是叶子模块，满足）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { projectRoot } from './projectRoot.js'

/** 数据目录配置文件：放在程序根（与 启动.bat 同级） */
export const DATA_DIR_FILE = 'data-dir.txt'

/** 未配置 data-dir.txt 时的默认数据根目录名（位于程序根下） */
export const DEFAULT_DATA_DIR_NAME = 'data'

export interface DataRoot {
  /** 实际数据根目录：data-dir.txt 指定，或默认 <项目根>/data */
  dir: string
  /** 缓存根：meta.db、各库 lib<id>/（library.db、缩略图、cookies）都在这下面 */
  cacheDir: string
  /** 照片库根：各库 lib<id>/（icloud/、import/）建在这下面 */
  photoLibDir: string
  /** 文件日志目录（绿色包启动器写 server.log；源码终端运行不强制落盘） */
  logsDir: string
  /** true = 由 data-dir.txt 指定；false = 默认 <项目根>/data */
  configured: boolean
}

/** 旧版默认布局（2026-12-21 前）：PhotoLib 在项目根、cache 在 server/cache */
export interface LegacyDefaultPaths {
  photoLibDir: string
  cacheDir: string
  metaDbPath: string
}

/** 默认数据根目录：`<项目根>/data` */
export function defaultDataRootDir(projectDir: string = projectRoot): string {
  return path.join(projectDir, DEFAULT_DATA_DIR_NAME)
}

/** 旧版默认布局的目录位置（迁移工具与启动守卫共用同一套规则） */
export function legacyDefaultPaths(projectDir: string = projectRoot): LegacyDefaultPaths {
  const cacheDir = path.join(projectDir, 'server', 'cache')
  return {
    photoLibDir: path.join(projectDir, 'PhotoLib'),
    cacheDir,
    metaDbPath: path.join(cacheDir, 'meta.db'),
  }
}

function hasAnyEntry(dir: string): boolean {
  try {
    return fs.readdirSync(dir).length > 0
  } catch {
    return false
  }
}

/**
 * 检测是否仍存在旧版默认数据：旧 meta.db 存在，或旧 PhotoLib 目录非空。
 * 空目录不算，避免删完数据留下的空壳导致误报。
 */
export function detectLegacyDefaultData(projectDir: string = projectRoot): LegacyDefaultPaths | null {
  const legacy = legacyDefaultPaths(projectDir)
  if (!fs.existsSync(legacy.metaDbPath) && !hasAnyEntry(legacy.photoLibDir)) return null
  return legacy
}

/**
 * 解析数据根（可传入项目目录，便于单测）。
 *
 * 文件格式很宽松：一行一个路径（只看第一行有效内容），支持 `#` 注释、空行、
 * UTF-8 BOM、CRLF；相对路径按项目目录解析。读不到/空文件一律回落默认 `<项目根>/data`。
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
    // 文件不存在或不可读 = 未配置，走默认数据根（不在这里报错；不可写由启动器/启动自检给提示）
  }

  const dir = configuredDir ?? defaultDataRootDir(projectDir)
  return {
    dir,
    cacheDir: path.join(dir, 'cache'),
    photoLibDir: path.join(dir, 'PhotoLib'),
    logsDir: path.join(dir, 'logs'),
    configured: configuredDir !== null,
  }
}

/** 进程级数据根（模块加载时定型一次） */
export const dataRoot: DataRoot = resolveDataRoot()
