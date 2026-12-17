/**
 * 云端对齐检查：报告的持久化
 *
 * 为什么落盘：
 *   ① 对比要跑一两分钟，用户关掉窗口再打开不该重跑；
 *   ② 报告里带 runId 与每条文件的 size/mtime，是 apply 时的白名单与复核基准。
 *
 * 为什么不放 DB：报告是「一次任务的结果快照」，天然带时间和库作用域，
 * 塞进 assets 库要多一张表 + 清理逻辑；JSON 文件 + 保留最近 10 份更简单。
 */
import fs from 'node:fs'
import path from 'node:path'
import { libraryPaths } from '../core/libraryRuntime.js'
import type { DiffReport } from './types.js'
import { createLogger } from '../core/logger.js'

const log = createLogger('clouddiff')

/** 保留最近多少份报告（按 runId 排序，旧的删掉） */
const KEEP_REPORTS = 10

/** 进程内「最近一次对比」结果，按库缓存目录隔离（多库可同时有各自报告） */
const activeReports = new Map<string, DiffReport | null>()

/** 报告目录（随库走；不传则取当前激活库的缓存目录） */
export function reportDir(cacheDir: string = libraryPaths().cacheDir): string {
  return path.join(cacheDir, 'cloud-diff')
}

/** 生成的 runId：可排序 + 短随机，兼作目录名 */
export function newRunId(now: Date = new Date()): string {
  const pad = (n: number): string => String(n).padStart(2, '0')
  const stamp =
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
    `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  const rand = Math.random().toString(36).slice(2, 6)
  return `${stamp}-${rand}`
}

/** 原子写（.tmp + rename）：并发读不会读到半截 JSON */
function writeJsonAtomic(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8')
  fs.renameSync(tmp, file)
}

/** 保存报告 + 只保留最近 KEEP_REPORTS 份 */
export function saveReport(report: DiffReport, cacheDir: string = libraryPaths().cacheDir): void {
  writeJsonAtomic(path.join(reportDir(cacheDir), `${report.runId}.json`), report)
  activeReports.set(cacheDir, report)
  pruneReports(cacheDir)
}

/** 删掉超额的历史报告（失败只记日志，不影响本次结果） */
function pruneReports(cacheDir: string): void {
  try {
    const names = fs
      .readdirSync(reportDir(cacheDir))
      .filter((n) => n.endsWith('.json'))
      .sort()
    for (const name of names.slice(0, Math.max(0, names.length - KEEP_REPORTS))) {
      fs.rmSync(path.join(reportDir(cacheDir), name), { force: true })
    }
  } catch (err) {
    log.warn('[clouddiff] 清理旧报告失败（忽略）', (err as Error).message)
  }
}

/** 读指定报告 */
export function loadReport(runId: string): DiffReport | null {
  try {
    const raw = fs.readFileSync(path.join(reportDir(), `${runId}.json`), 'utf8')
    return JSON.parse(raw) as DiffReport
  } catch {
    return null
  }
}

/** 读最近一份报告（进程重启后恢复界面用） */
export function loadLatestReport(cacheDir: string = libraryPaths().cacheDir): DiffReport | null {
  try {
    const names = fs
      .readdirSync(reportDir(cacheDir))
      .filter((n) => n.endsWith('.json'))
      .sort()
    const latest = names[names.length - 1]
    if (!latest) return null
    return JSON.parse(fs.readFileSync(path.join(reportDir(cacheDir), latest), 'utf8')) as DiffReport
  } catch {
    return null
  }
}

/** 当前库的报告（内存优先；没有则尝试读盘） */
export function getActiveReport(cacheDir: string = libraryPaths().cacheDir): DiffReport | null {
  if (activeReports.has(cacheDir)) return activeReports.get(cacheDir) ?? null
  const loaded = loadLatestReport(cacheDir)
  activeReports.set(cacheDir, loaded)
  return loaded
}

export function setActiveReport(report: DiffReport | null, cacheDir: string = libraryPaths().cacheDir): void {
  activeReports.set(cacheDir, report)
}

/** 报告在删除库时丢弃；不传 cacheDir 则清空全部（仅在明确需要全清时用） */
export function clearActiveReport(cacheDir?: string): void {
  if (cacheDir === undefined) activeReports.clear()
  else activeReports.delete(cacheDir)
}
