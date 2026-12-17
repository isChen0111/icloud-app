/**
 * 日期数据一次性回填 CLI（配合 library.db v8：把旧 legacy 日期升级为统一解析结果）
 *
 * 用法：
 *   npm run dates:backfill                                 # 默认：只读 dry-run 当前激活库
 *   npm run dates:backfill -- --library 1                  # 指定库（id）
 *   npm run dates:backfill -- --all-libraries              # 所有库
 *   npm run dates:backfill -- --all-rows                   # 连同非 legacy 行一起按新解析器重算
 *   npm run dates:backfill -- --apply                      # 正式写库（必须先停应用！会自动备份）
 *
 * 安全约定：
 *   - 不带 --apply 永远只读：只读连接、不跑迁移、不写表，只生成报告（默认写到库缓存下的
 *     date-backfill-backups/）；
 *   - --apply 会先做 VACUUM INTO 备份并校验 integrity_check 与行数，然后才跑迁移与分批更新；
 *   - 每批一个事务，更新 date_taken（兼容投影）与 assets_fts；中断后重跑只处理剩余 legacy 行；
 *   - 只读取原始照片/视频，绝不写 EXIF、不改名/移动/删除文件、不重建缩略图。
 *
 * 注意：--apply 前必须停止应用（以及同步/导入/扫描任务），否则进程内连接与后台任务可能
 * 同时写库；脚本只保证 SQLite 事务一致，不能替代停机。
 */
import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import {
  closeMetaDb,
  getActiveLibrary,
  getLibraryById,
  listLibraries,
  type LibraryRow,
} from './db/libraries.js'
import { initializeLibraryDb } from './db/libraryMigrations.js'
import {
  BACKFILL_BATCH_SIZE,
  BACKFILL_CONCURRENCY,
  backupLibraryDb,
  runDateBackfill,
  type BackfillReport,
} from './maintenance/dateBackfill.js'

function argValue(flag: string): string | null {
  const index = process.argv.indexOf(flag)
  if (index === -1) return null
  const value = process.argv[index + 1]
  if (!value || value.startsWith('--')) return null
  return value
}

function intArg(flag: string, fallback: number): number {
  const raw = argValue(flag)
  if (!raw) return fallback
  const n = Number(raw)
  if (!Number.isInteger(n) || n < 1) throw new Error(`${flag} 需要正整数，收到: ${raw}`)
  return n
}

function stampNow(): string {
  const d = new Date()
  const p = (n: number, w = 2): string => String(n).padStart(w, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

function usage(): void {
  console.log(`
日期数据一次性回填

  npm run dates:backfill -- [选项]

选项：
  --apply                 正式写库（默认只读 dry-run；执行前请先停止应用）
  --library <id>          目标照片库 id（默认当前激活库）
  --all-libraries         依次处理所有照片库（遇错停止）
  --all-rows              除 legacy 外也重算所有已有日期（按稳定性合并规则）
  --concurrency <n>       元数据读取并发（默认 ${BACKFILL_CONCURRENCY}）
  --batch-size <n>        每批处理/提交行数（默认 ${BACKFILL_BATCH_SIZE}）
  --report <path>         指定 JSON 报告输出路径
  -h, --help              显示本帮助

说明：
  - dry-run 只读，不跑迁移、不写库表；--apply 会先自动备份 library.db 并校验备份完整性；
  - 回填只更新数据库日期列 + FTS 索引，不修改任何原始照片/视频文件，不动缩略图缓存。
`)
}

function selectLibraries(libraryArg: string | null, allLibraries: boolean): LibraryRow[] {
  const all = listLibraries()
  if (all.length === 0) throw new Error('还没有照片库，先在应用里创建照片库')
  if (allLibraries) return all
  if (libraryArg) {
    if (!/^\d+$/.test(libraryArg)) throw new Error(`--library 需要数字 id，收到: ${libraryArg}`)
    const lib = getLibraryById(Number(libraryArg))
    if (!lib) throw new Error(`找不到照片库 id=${libraryArg}；现有库：${all.map((l) => `#${l.id} ${l.name}`).join('、')}`)
    return [lib]
  }
  const active = getActiveLibrary()
  if (active) return [active]
  if (all.length === 1) return all
  throw new Error(`当前没有激活库；请用 --library <id> 指定。现有库：${all.map((l) => `#${l.id} ${l.name}`).join('、')}`)
}

function printSummary(lib: LibraryRow, report: BackfillReport): void {
  const lines: string[] = []
  lines.push('')
  lines.push(`══════ 日期回填${report.mode === 'dry-run' ? '预演（只读，未写库）' : '执行结果'} ══════`)
  lines.push(`照片库：#${lib.id} ${lib.name}`)
  lines.push(`库根目录：${lib.library_root}`)
  lines.push(`数据库：${lib.cache_dir}${path.sep}library.db`)
  lines.push(`资产总数：${report.totalAssets}，本轮待处理：${report.targets}`)
  lines.push(
    `处理完成：${report.processed}，${report.mode === 'dry-run' ? '计划更新' : '已更新'}：${report.updated}，不变：${report.unchanged}，跳过：${report.skipped}`,
  )
  lines.push(`本地日期跨天变化：${report.localDateChanged} 行；签名与库记录不一致：${report.signatureChanged} 行；使用实况配对视频补日期：${report.pairedVideoUsed} 行`)
  const srcText = Object.entries(report.bySource)
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `${k}=${v}`)
    .join('、')
  lines.push(`（预计/实际）日期来源分布：${srcText || '无'}`)
  if (report.skipped > 0) {
    const skipText = Object.entries(report.skippedByStatus)
      .map(([k, v]) => `${k}=${v}`)
      .join('、')
    lines.push(`跳过原因：${skipText}`)
    for (const s of report.skippedRows.slice(0, 10)) {
      lines.push(`  ! id=${s.id} ${s.status} ${s.filePath}${s.detail ? `（${s.detail}）` : ''}`)
    }
    if (report.skippedRows.length > 10) lines.push(`  … 其余 ${report.skippedRows.length - 10} 条见报告 JSON`)
  }
  if (report.changes.length > 0) {
    lines.push('')
    lines.push(`示例变更（前 ${Math.min(5, report.changes.length)} 条）：`)
    for (const c of report.changes.slice(0, 5)) {
      lines.push(
        `  #${c.id} ${c.filePath}: ${c.old.takenAtLocal || c.old.dateTaken || '(空)'} [${c.old.dateSource || '空'}] → ${c.new.takenAtLocal} [${c.new.dateSource}/${c.new.dateConfidence}]`,
      )
    }
  }
  if (report.backup) {
    lines.push('')
    lines.push(`数据库备份（升级前）：${report.backup.path}（${report.backup.rows} 行，${report.backup.bytes} 字节，已通过 integrity_check）`)
  }
  if (report.verification) {
    const v = report.verification
    lines.push('')
    lines.push(`══════ 升级后全量校验：${v.ok ? '✓ 全部通过' : '✗ 存在问题'} ══════`)
    lines.push(`资产总数 ${v.totalAssets}；月份分组 ${v.monthCount} 个；首页排序样本 ${v.firstPageCount} 行`)
    const entries = Object.entries(v.problems)
    if (v.ok) {
      lines.push('日期列完整性、枚举、UTC↔本地换算、兼容列、FTS 全量逐行、月份聚合、首页排序 SQL 均一致')
    } else {
      for (const [k, n] of entries) {
        if (n > 0) lines.push(`  ✗ ${k}=${n}`)
      }
      for (const s of v.samples.slice(0, 15)) lines.push(`    - ${s}`)
      if (v.samples.length > 15) lines.push(`    … 其余样本见报告 JSON`)
    }
  }
  if (report.reportPath) {
    lines.push('')
    lines.push(`报告 JSON：${report.reportPath}`)
  }
  if (report.mode === 'dry-run') {
    lines.push('')
    lines.push('以上为只读预演，未改动数据库。核对无误后，先停止应用/同步/导入，再执行：')
    lines.push(`  npm run dates:backfill -- --library ${lib.id} --apply`)
  }
  console.log(lines.join('\n'))
}

async function processLibrary(
  lib: LibraryRow,
  opts: { apply: boolean; allRows: boolean; concurrency: number; batchSize: number; reportArg: string | null },
): Promise<boolean> {
  const dbPath = path.join(lib.cache_dir, 'library.db')
  if (!fs.existsSync(dbPath)) throw new Error(`照片库 #${lib.id} 的数据库不存在: ${dbPath}`)
  if (!fs.existsSync(lib.library_root)) throw new Error(`照片库 #${lib.id} 的目录不存在: ${lib.library_root}`)

  const backupDir = path.join(lib.cache_dir, 'date-backfill-backups')
  fs.mkdirSync(backupDir, { recursive: true })
  const stamp = stampNow()
  const reportPath =
    opts.reportArg ?? path.join(backupDir, `date-backfill-${opts.apply ? 'apply' : 'dryrun'}-${stamp}.json`)
  fs.mkdirSync(path.dirname(reportPath), { recursive: true })

  if (!opts.apply) {
    let db: Database.Database | null = null
    try {
      try {
        db = new Database(dbPath, { readonly: true, fileMustExist: true })
      } catch (err) {
        // WAL 库在没有 -shm/需要恢复时可能无法只用 readonly 打开：退回普通连接但 query_only 禁止写入
        console.log(`! 只读连接失败（${(err as Error).message}），改用 query_only 只读模式（不会写任何表）`)
        db = new Database(dbPath, { fileMustExist: true })
        db.pragma('query_only = ON')
      }
      let lastPrint = 0
      const report = await runDateBackfill(db, {
        rootDir: lib.library_root,
        apply: false,
        allRows: opts.allRows,
        batchSize: opts.batchSize,
        concurrency: opts.concurrency,
        onProgress: (p) => {
          const now = Date.now()
          if (now - lastPrint > 2000 || p.done === p.total) {
            lastPrint = now
            console.log(`  [预演] ${p.done}/${p.total} 待更新 ${p.updated} 跳过 ${p.skipped}`)
          }
        },
      })
      report.dbPath = dbPath
      report.reportPath = reportPath
      fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), 'utf8')
      printSummary(lib, report)
      return true
    } finally {
      db?.close()
    }
  }

  // --apply：先打印强提醒；正式写入前必须完成备份
  console.log('\n⚠ 即将写入数据库：请确认应用已停止、没有同步/导入/扫描任务在运行。')
  let db: Database.Database | null = null
  try {
    db = new Database(dbPath, { fileMustExist: true })
    const backupPath = path.join(backupDir, `library-${stamp}-before-date-backfill.db`)
    const backup = backupLibraryDb(db, backupPath)
    console.log(`✓ 已备份数据库并通过完整性校验：${backup.path}（${backup.rows} 行）`)

    db.pragma('journal_mode = WAL')
    db.pragma('synchronous = NORMAL')
    const migration = initializeLibraryDb(db)
    if (migration.applied.length > 0) {
      console.log(`已应用 schema 迁移：v${migration.from} → v${migration.to}（${migration.applied.join(', ')}）`)
    }

    let lastPrint = 0
    const report = await runDateBackfill(db, {
      rootDir: lib.library_root,
      apply: true,
      allRows: opts.allRows,
      batchSize: opts.batchSize,
      concurrency: opts.concurrency,
      onProgress: (p) => {
        const now = Date.now()
        if (now - lastPrint > 2000 || p.done === p.total) {
          lastPrint = now
          console.log(`  [写入] ${p.done}/${p.total} 已更新 ${p.updated} 跳过 ${p.skipped}`)
        }
      },
    })
    report.dbPath = dbPath
    report.backup = backup
    report.reportPath = reportPath
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), 'utf8')
    printSummary(lib, report)
    if (!report.verification?.ok) {
      console.error('\n✗ 升级后校验未通过：原数据库备份保留在上面的路径；请将报告发给助手排查，勿直接继续清理兼容代码。')
      return false
    }
    return true
  } finally {
    db?.close()
  }
}

async function main(): Promise<void> {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    usage()
    return
  }
  const apply = process.argv.includes('--apply')
  const allRows = process.argv.includes('--all-rows')
  const allLibraries = process.argv.includes('--all-libraries')
  const libraryArg = argValue('--library')
  const concurrency = intArg('--concurrency', BACKFILL_CONCURRENCY)
  const batchSize = Math.min(500, intArg('--batch-size', BACKFILL_BATCH_SIZE))
  const reportArg = argValue('--report')

  if (apply) {
    console.log('模式：正式写入（--apply）')
  } else {
    console.log('模式：只读预演（dry-run）。正式写入请追加 --apply，且先停止应用。')
  }

  let libraries: LibraryRow[]
  try {
    libraries = selectLibraries(libraryArg, allLibraries)
  } catch (err) {
    console.error(`✗ ${(err as Error).message}`)
    process.exitCode = 1
    closeMetaDb()
    return
  }
  console.log(`目标照片库：${libraries.map((l) => `#${l.id} ${l.name}`).join('、')}`)

  let allOk = true
  for (const lib of libraries) {
    const ok = await processLibrary(lib, { apply, allRows, concurrency, batchSize, reportArg })
    if (!ok) {
      allOk = false
      break
    }
  }
  closeMetaDb()
  if (!allOk) process.exitCode = 1
}

main().catch((err) => {
  console.error(`\n✗ 日期回填失败：${(err as Error).stack ?? String(err)}`)
  closeMetaDb()
  process.exitCode = 1
})