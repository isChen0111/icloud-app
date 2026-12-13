/**
 * meta.db 每日首启备份（阶段 3.5-A 第 3 项）
 *
 * 为什么备份 meta.db 而不是整个 cache：meta.db 是所有库的目录（库名、路径、账号），
 * 几十 KB，一旦损坏就是「照片还在磁盘上，但应用里一个库都没有」。照片本身有磁盘上的
 * 原文件，缩略图可重建，只有这份注册表无处可恢复。
 *
 * 必须**在迁移之前**备份：迁移是唯一会改 meta.db 结构的动作，出事之后才备份等于备份了
 * 一份坏的。所以调用点在 main() 里、`getMetaDb()` 之前。
 *
 * 为什么用 `VACUUM INTO` 而不是复制文件：meta.db 是 WAL 模式，直接拷 .db 会漏掉
 * `-wal` 里的最新事务；WAL 恢复要三件套齐全，用户恢复时只会拿一个文件。
 * `VACUUM INTO` 走的是 SQLite 自己的快照逻辑，产出一个**已合并、单文件、可直接打开**的库。
 *
 * 每天只备一份：首启时若今天的文件已存在就跳过。留着这份是为了「迁移前后对比」，
 * 不是为了版本历史——保留 7 份够覆盖一周内任何一次误升级。
 */
import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import { config } from '../config.js'
import { createLogger } from '../core/logger.js'

const log = createLogger('db')

/** 保留份数（天）。7 份 × 约 120 KB，成本可忽略 */
export const META_BACKUP_KEEP = 7

export interface MetaBackupResult {
  /** 本次新建的备份文件路径；今天已经备过 / 库还不存在时为 null */
  created: string | null
  /** 本次清掉的旧备份数量 */
  pruned: number
}

/** 本地日期（不是 UTC）：用户看到「每天的备份」应该按他的日历切分 */
function localDateStamp(now: Date): string {
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

const BACKUP_NAME = /^meta-\d{4}-\d{2}-\d{2}\.db$/

/**
 * 备份一次（今天已备过就跳过）。
 *
 * @param metaPath 注册表路径（默认 config.metaDbPath）
 * @param backupDir 备份目录（默认 `<meta 所在目录>/_bak/meta`）
 * @param now 注入时间，便于测试
 */
export function backupMetaDbOncePerDay(
  metaPath: string = config.metaDbPath,
  backupDir: string = path.join(path.dirname(metaPath), '_bak', 'meta'),
  now: Date = new Date(),
): MetaBackupResult {
  // 全新安装：还没有注册表，没什么可备（迁移会把它建出来）
  if (!fs.existsSync(metaPath)) return { created: null, pruned: 0 }

  const target = path.join(backupDir, `meta-${localDateStamp(now)}.db`)
  if (fs.existsSync(target)) return { created: null, pruned: 0 }

  fs.mkdirSync(backupDir, { recursive: true })

  // 打开源库（这一步会顺带做 WAL 恢复，非破坏性；迁移由随后的 getMetaDb 负责）
  const src = new Database(metaPath)
  try {
    // 路径里的单引号在 SQL 字符串里要写两遍；备份目录是我们自己拼的，但仍照规矩转义
    src.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`)
  } catch (err) {
    // 备份失败不阻断启动：它只是保险，不该成为「打不开应用」的原因
    log.warn(`[db] meta.db 备份失败（不影响启动）: ${(err as Error).message}`)
    try {
      fs.rmSync(target, { force: true })
    } catch {
      // 忽略：残留一个半截文件也无害，下次会因「今天已备过」而跳过——所以下面自己删
    }
    return { created: null, pruned: 0 }
  } finally {
    src.close()
  }

  log.info(`[db] meta.db 已备份：${target}`)
  return { created: target, pruned: pruneOldBackups(backupDir, META_BACKUP_KEEP) }
}

/** 只留最新 keep 份（按文件名即日期排序，不依赖文件系统 mtime） */
export function pruneOldBackups(backupDir: string, keep: number): number {
  let names: string[]
  try {
    names = fs.readdirSync(backupDir).filter((name) => BACKUP_NAME.test(name))
  } catch {
    return 0
  }
  names.sort() // meta-YYYY-MM-DD.db 的字典序就是时间序
  const stale = names.slice(0, Math.max(0, names.length - keep))
  let pruned = 0
  for (const name of stale) {
    try {
      fs.rmSync(path.join(backupDir, name), { force: true })
      pruned++
    } catch (err) {
      log.warn(`[db] 清理旧备份失败（跳过）: ${name} ${(err as Error).message}`)
    }
  }
  return pruned
}
