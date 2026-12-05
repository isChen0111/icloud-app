/**
 * 云端对齐检查：报告与回收区的持久化
 *
 * 为什么落盘：
 *   ① 对比要跑一两分钟，用户关掉窗口再打开不该重跑；
 *   ② 回收区必须跨进程存活 —— 它是「删了还能恢复」的唯一依据；
 *   ③ 报告里带 runId 与每条文件的 size/mtime，是 apply 时的白名单与复核基准。
 *
 * 为什么不放 DB：报告是「一次任务的结果快照」，天然带时间和库作用域，
 * 塞进 assets 库要多两张表 + 清理逻辑；JSON 文件 + 保留最近 10 份更简单。
 * 回收区同理，manifest.json 与文件放在一起，恢复时只依赖这一份目录。
 */
import fs from 'node:fs'
import path from 'node:path'
import { config } from '../config.js'
import type { DiffReport, TrashBatch } from './types.js'

/** 保留最近多少份报告（按 runId 排序，旧的删掉） */
const KEEP_REPORTS = 10

/** 当前进程内「最近一次对比」的结果（重开窗口直接读它，避免反复读盘） */
let activeReport: DiffReport | null = null

/** 报告目录（随激活库切换，路径由 config.cacheDir 决定） */
export function reportDir(): string {
  return path.join(config.cacheDir, 'cloud-diff')
}

/** 回收区根目录 */
export function trashRoot(): string {
  return path.join(config.cacheDir, 'sync-trash')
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
export function saveReport(report: DiffReport): void {
  writeJsonAtomic(path.join(reportDir(), `${report.runId}.json`), report)
  activeReport = report
  pruneReports()
}

/** 删掉超额的历史报告（失败只记日志，不影响本次结果） */
function pruneReports(): void {
  try {
    const names = fs
      .readdirSync(reportDir())
      .filter((n) => n.endsWith('.json'))
      .sort()
    for (const name of names.slice(0, Math.max(0, names.length - KEEP_REPORTS))) {
      fs.rmSync(path.join(reportDir(), name), { force: true })
    }
  } catch (err) {
    console.warn('[clouddiff] 清理旧报告失败（忽略）', (err as Error).message)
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
export function loadLatestReport(): DiffReport | null {
  try {
    const names = fs
      .readdirSync(reportDir())
      .filter((n) => n.endsWith('.json'))
      .sort()
    const latest = names[names.length - 1]
    if (!latest) return null
    return JSON.parse(fs.readFileSync(path.join(reportDir(), latest), 'utf8')) as DiffReport
  } catch {
    return null
  }
}

/** 当前报告（内存优先；没有则尝试读盘） */
export function getActiveReport(): DiffReport | null {
  return activeReport ?? (activeReport = loadLatestReport())
}

export function setActiveReport(report: DiffReport | null): void {
  activeReport = report
}

/** 报告在库切换 / 删除库时要丢弃（路径变了，旧报告没有意义） */
export function clearActiveReport(): void {
  activeReport = null
}

/** batchId 只允许安全字符（它会拼进路径） */
export function isValidBatchId(batchId: string): boolean {
  return /^[0-9]{8}-[0-9]{6}-[a-z0-9]{4}$/.test(batchId)
}

/** 新的回收批次 id：与 runId 同构，另起时间戳 */
export function newBatchId(now: Date = new Date()): string {
  return newRunId(now)
}

export function trashBatchDir(batchId: string): string {
  return path.join(trashRoot(), batchId)
}

/** 写批次 manifest */
export function writeTrashBatch(batch: TrashBatch): void {
  writeJsonAtomic(path.join(trashBatchDir(batch.batchId), 'manifest.json'), batch)
}

/** 读批次 manifest；不存在/损坏返回 null */
export function readTrashBatch(batchId: string): TrashBatch | null {
  try {
    const raw = fs.readFileSync(path.join(trashBatchDir(batchId), 'manifest.json'), 'utf8')
    return JSON.parse(raw) as TrashBatch
  } catch {
    return null
  }
}

export interface TrashBatchSummary {
  batchId: string
  createdAt: string
  count: number
  bytes: number
  runId: string
  partial: number
}

/** 回收区批次列表（按时间倒序） */
export function listTrashBatches(): TrashBatchSummary[] {
  let names: string[] = []
  try {
    names = fs.readdirSync(trashRoot(), { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
  } catch {
    return [] // 没跑过清理
  }
  const out: TrashBatchSummary[] = []
  for (const name of names) {
    const batch = readTrashBatch(name)
    if (!batch) continue // 写到一半的批次：不展示，等用户手动处理
    out.push({
      batchId: batch.batchId,
      createdAt: batch.createdAt,
      count: batch.items.length,
      bytes: batch.items.reduce((sum, item) => sum + (item.size ?? 0), 0),
      runId: batch.runId,
      partial: batch.partial ?? 0,
    })
  }
  out.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0))
  return out
}

/** 彻底删除一个批次（应用内回收站，不进系统回收站） */
export function deleteTrashBatch(batchId: string): void {
  fs.rmSync(trashBatchDir(batchId), { recursive: true, force: true })
}

/** 清空回收区 */
export function clearAllTrash(): void {
  fs.rmSync(trashRoot(), { recursive: true, force: true })
}
