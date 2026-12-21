/**
 * 旧版默认数据布局 → 统一 `<项目根>/data/{PhotoLib,cache}` 的一次性迁移。
 *
 * 旧布局（2026-12-21 前）：
 *   照片库 = <项目根>/PhotoLib
 *   缓存   = <项目根>/server/cache
 * 新布局：
 *   照片库 = <项目根>/data/PhotoLib
 *   缓存   = <项目根>/data/cache
 *
 * 迁移必须同时做两件事，缺一不可：
 *   1. 移动两棵目录树（同卷 rename，不复制大文件）；
 *   2. 改写 meta.db 的 libraries 表中保存的绝对路径（library_root / cache_dir / cookie_dir）。
 * 只改默认路径代码而不改旧库绝对路径，后端会继续去旧位置找库。
 *
 * 安全策略：
 *   - 已配置 data-dir.txt 的用户不走本迁移（其数据根本来就不在旧默认位置）；
 *   - 目标 data/ 非空则拒绝，避免覆盖；
 *   - 迁移前用 VACUUM INTO 备份 meta.db（WAL 下直接拷贝 .db 会漏数据）；
 *   - 任一步失败则把目录改名回原位，并用备份恢复 meta.db；
 *   - 纯函数式 plan 供 CLI --dry-run 使用，真正执行由 execute 完成。
 */
import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import { DATA_DIR_FILE, defaultDataRootDir, legacyDefaultPaths, resolveDataRoot } from './dataRoot.js'

export interface MigrationPathTarget {
  oldPath: string
  /** 位于旧默认前缀下时给出新路径；外部路径为 null（保持不动） */
  newPath: string | null
  /** 迁移前该路径是否存在（迁移后必须保持同样的存在性） */
  existed: boolean
}

export interface MigrationLibraryRow {
  id: number
  name: string
  libraryRoot: MigrationPathTarget
  cacheDir: MigrationPathTarget
  cookieDir: MigrationPathTarget
}

export interface DataRootMigrationPlan {
  projectRoot: string
  oldPhotoLibDir: string
  oldCacheDir: string
  oldMetaDbPath: string
  newDataRoot: string
  newPhotoLibDir: string
  newCacheDir: string
  newMetaDbPath: string
  hasOldPhotoLib: boolean
  rows: MigrationLibraryRow[]
  /** 不属于旧默认前缀、不会被改写的路径数量（正常应为 0） */
  untouchedPathCount: number
}

export interface DirSummary {
  files: number
  bytes: number
}

export interface DataRootMigrationResult {
  plan: DataRootMigrationPlan
  backupMetaPath: string
  movedPhotoLib: boolean
  movedCache: boolean
  before: { photoLib: DirSummary | null; cache: DirSummary }
  after: { photoLib: DirSummary | null; cache: DirSummary }
}

interface RawLibraryRow {
  id: number
  name: string
  library_root: string
  cache_dir: string
  cookie_dir: string
}

function mapPathToNewRoot(value: string, oldBase: string, newBase: string): string | null {
  const rel = path.relative(oldBase, value)
  if (rel === '') return newBase
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null
  return path.join(newBase, rel)
}

function targetFor(value: string, oldBase: string, newBase: string): MigrationPathTarget {
  return {
    oldPath: value,
    newPath: mapPathToNewRoot(value, oldBase, newBase),
    existed: fs.existsSync(value),
  }
}

function summarizeDir(dir: string): DirSummary {
  let files = 0
  let bytes = 0
  const stack = [dir]
  while (stack.length > 0) {
    const current = stack.pop()!
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) {
        stack.push(full)
      } else if (entry.isFile()) {
        files += 1
        try {
          bytes += fs.statSync(full).size
        } catch {
          // 统计失败不影响主流程
        }
      }
    }
  }
  return { files, bytes }
}

function formatStamp(now: Date): string {
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  const hh = String(now.getHours()).padStart(2, '0')
  const mm = String(now.getMinutes()).padStart(2, '0')
  const ss = String(now.getSeconds()).padStart(2, '0')
  return `${y}${m}${d}-${hh}${mm}${ss}`
}

/** 只读检查并生成迁移计划，不改动任何文件 */
export function planDefaultDataRootMigration(projectDir: string): DataRootMigrationPlan {
  if (resolveDataRoot(projectDir).configured) {
    throw new Error(
      `检测到 ${DATA_DIR_FILE}：当前已显式配置数据根，不走默认布局迁移（该文件位于 ${projectDir}）。`,
    )
  }
  if (fs.existsSync(path.join(projectDir, DATA_DIR_FILE))) {
    // 文件存在但内容无效（空/仅注释）时 resolveDataRoot 回落默认；仍提示用户先确认文件内容
    throw new Error(
      `检测到无效的 ${DATA_DIR_FILE}（没有有效路径行）。请删除它或写入明确的数据根路径后再迁移。`,
    )
  }

  const old = legacyDefaultPaths(projectDir)
  const newDataRoot = defaultDataRootDir(projectDir)
  const newPhotoLibDir = path.join(newDataRoot, 'PhotoLib')
  const newCacheDir = path.join(newDataRoot, 'cache')
  const newMetaDbPath = path.join(newCacheDir, 'meta.db')
  const hasOldPhotoLib = fs.existsSync(old.photoLibDir)

  if (!fs.existsSync(old.metaDbPath)) {
    throw new Error(
      `未找到旧版默认注册表：${old.metaDbPath}。` +
        '如果这是全新安装，直接用新代码启动即可，不需要迁移；如果数据在其他位置，请配置 data-dir.txt。',
    )
  }
  if (fs.existsSync(newDataRoot) && fs.readdirSync(newDataRoot).length > 0) {
    throw new Error(`目标数据根已存在且非空：${newDataRoot}。为避免覆盖，迁移已中止。`)
  }

  const db = new Database(old.metaDbPath, { fileMustExist: true })
  let rawRows: RawLibraryRow[]
  try {
    rawRows = db
      .prepare('SELECT id, name, library_root, cache_dir, cookie_dir FROM libraries ORDER BY id ASC')
      .all() as RawLibraryRow[]
  } finally {
    db.close()
  }

  const rows: MigrationLibraryRow[] = rawRows.map((row) => ({
    id: row.id,
    name: row.name,
    libraryRoot: targetFor(row.library_root, old.photoLibDir, newPhotoLibDir),
    cacheDir: targetFor(row.cache_dir, old.cacheDir, newCacheDir),
    cookieDir: targetFor(row.cookie_dir, old.cacheDir, newCacheDir),
  }))

  let untouchedPathCount = 0
  for (const row of rows) {
    for (const target of [row.libraryRoot, row.cacheDir, row.cookieDir]) {
      if (target.newPath === null) untouchedPathCount += 1
    }
  }

  return {
    projectRoot: projectDir,
    oldPhotoLibDir: old.photoLibDir,
    oldCacheDir: old.cacheDir,
    oldMetaDbPath: old.metaDbPath,
    newDataRoot,
    newPhotoLibDir,
    newCacheDir,
    newMetaDbPath,
    hasOldPhotoLib,
    rows,
    untouchedPathCount,
  }
}

function restoreMetaFromBackup(metaPath: string, backupPath: string): void {
  for (const suffix of ['-wal', '-shm']) {
    fs.rmSync(metaPath + suffix, { force: true })
  }
  fs.copyFileSync(backupPath, metaPath)
}

/**
 * 执行迁移（要求后端已停止）。失败时尽力回滚目录与 meta.db，并在错误里说明回滚结果。
 */
export function executeDefaultDataRootMigration(
  projectDir: string,
  now: Date = new Date(),
): DataRootMigrationResult {
  const plan = planDefaultDataRootMigration(projectDir)

  const stamp = formatStamp(now)
  const backupDirName = `data-root-migration-${stamp}`
  const backupOldDir = path.join(plan.oldCacheDir, '_bak', backupDirName)
  const backupOldMeta = path.join(backupOldDir, 'meta.db')
  const backupNewMeta = path.join(plan.newCacheDir, '_bak', backupDirName, 'meta.db')

  // 先备份 meta.db（此时尚未移动任何目录；备份随后续 cache 一起被移动）
  fs.mkdirSync(backupOldDir, { recursive: true })
  const sourceDb = new Database(plan.oldMetaDbPath, { fileMustExist: true })
  try {
    sourceDb.exec(`VACUUM INTO '${backupOldMeta.replace(/'/g, "''")}'`)
  } finally {
    sourceDb.close()
  }

  const before = {
    photoLib: plan.hasOldPhotoLib ? summarizeDir(plan.oldPhotoLibDir) : null,
    cache: summarizeDir(plan.oldCacheDir),
  }

  let movedPhotoLib = false
  let movedCache = false
  try {
    fs.mkdirSync(plan.newDataRoot, { recursive: true })
    if (plan.hasOldPhotoLib) {
      fs.renameSync(plan.oldPhotoLibDir, plan.newPhotoLibDir)
      movedPhotoLib = true
    }
    fs.renameSync(plan.oldCacheDir, plan.newCacheDir)
    movedCache = true

    const db = new Database(plan.newMetaDbPath)
    try {
      const update = db.prepare(
        'UPDATE libraries SET library_root = ?, cache_dir = ?, cookie_dir = ? WHERE id = ?',
      )
      db.transaction(() => {
        for (const row of plan.rows) {
          if (!row.libraryRoot.newPath && !row.cacheDir.newPath && !row.cookieDir.newPath) {
            continue
          }
          update.run(
            row.libraryRoot.newPath ?? row.libraryRoot.oldPath,
            row.cacheDir.newPath ?? row.cacheDir.oldPath,
            row.cookieDir.newPath ?? row.cookieDir.oldPath,
            row.id,
          )
        }
      })()
    } finally {
      db.close()
    }

    for (const row of plan.rows) {
      for (const target of [row.libraryRoot, row.cacheDir, row.cookieDir]) {
        if (target.newPath === null) continue
        const existsNow = fs.existsSync(target.newPath)
        if (existsNow !== target.existed) {
          throw new Error(
            `迁移后路径存在性不一致：${target.oldPath} → ${target.newPath}（迁移前存在=${target.existed}）`,
          )
        }
      }
    }

    const after = {
      photoLib: movedPhotoLib ? summarizeDir(plan.newPhotoLibDir) : null,
      cache: summarizeDir(plan.newCacheDir),
    }
    if (
      before.cache.files !== after.cache.files ||
      before.cache.bytes !== after.cache.bytes ||
      (before.photoLib &&
        after.photoLib &&
        (before.photoLib.files !== after.photoLib.files || before.photoLib.bytes !== after.photoLib.bytes))
    ) {
      throw new Error('迁移前后文件数量或总大小不一致，已中止并准备回滚。')
    }

    return {
      plan,
      backupMetaPath: backupNewMeta,
      movedPhotoLib,
      movedCache,
      before,
      after,
    }
  } catch (err) {
    const originalMessage = err instanceof Error ? err.message : String(err)
    let rollbackStatus = '已回滚目录与 meta.db'
    try {
      if (movedCache) {
        if (fs.existsSync(backupNewMeta)) restoreMetaFromBackup(plan.newMetaDbPath, backupNewMeta)
        fs.renameSync(plan.newCacheDir, plan.oldCacheDir)
      }
      if (movedPhotoLib) {
        fs.renameSync(plan.newPhotoLibDir, plan.oldPhotoLibDir)
      }
      try {
        if (fs.existsSync(plan.newDataRoot) && fs.readdirSync(plan.newDataRoot).length === 0) {
          fs.rmdirSync(plan.newDataRoot)
        }
      } catch {
        // 清理空目标目录失败不掩盖原始错误
      }
    } catch (rollbackErr) {
      const rbMsg = rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)
      rollbackStatus =
        `回滚失败：${rbMsg}。请手动检查：` +
        `旧目录 ${plan.oldPhotoLibDir} / ${plan.oldCacheDir}，备份 ${backupNewMeta}`
    }
    throw new Error(`数据根迁移失败：${originalMessage}；${rollbackStatus}`)
  }
}
