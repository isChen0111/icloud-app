/**
 * 视频迁移：批次台账（落盘）
 *
 * 为什么必须落盘而不是只放内存：
 *   ① 删除云端是不可逆动作。进程被杀 / 断电时，磁盘上必须有一份「哪些已经删了、
 *      哪些搬到哪了」的记录，否则重启后完全无法判断本地这份文件该不该留；
 *   ② 出现「云端已删、本地还没搬」的中间态时，下次只补搬迁（不重复删云端）；
 *   ③ 「已迁移 X GB」的进度必须跨重启成立，否则分母（iCloud 视频总量）会一直被自己算小。
 *
 * 路径：`cache/lib<N>/migrate-batches/<batchId>.json`，随激活库隔离；
 * 台账里仍记 libraryId，读取时校验，避免库迁移后串号。
 */
import fs from 'node:fs'
import path from 'node:path'
import { config } from '../config.js'
import type { MigrateBatch, MigrateLedgerEntry } from './types.js'

/** 批次 id：与 clouddiff 的 runId 同构（可排序 + 短随机，兼作文件名） */
export function newBatchId(now: Date = new Date()): string {
  const pad = (n: number): string => String(n).padStart(2, '0')
  const stamp =
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
    `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  const rand = Math.random().toString(36).slice(2, 6)
  return `${stamp}-${rand}`
}

export function isValidBatchId(batchId: string): boolean {
  return /^[0-9]{8}-[0-9]{6}-[a-z0-9]{4}$/.test(batchId)
}

export function batchDir(): string {
  return path.join(config.cacheDir, 'migrate-batches')
}

/** 原子写（.tmp + rename）：并发读不会读到半截 JSON */
function writeJsonAtomic(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8')
  fs.renameSync(tmp, file)
}

/**
 * `getMovedIds()` 的缓存（见该函数）。放在这里是为了让 `writeBatch()` 能就近失效。
 * 键里带 `dir`：切库后台账目录换了，缓存必须跟着失效。
 */
let movedCache: { dir: string; ids: Set<number> } | null = null

export function writeBatch(batch: MigrateBatch): void {
  if (!isValidBatchId(batch.batchId)) throw new Error(`非法批次 id：${batch.batchId}`)
  writeJsonAtomic(path.join(batchDir(), `${batch.batchId}.json`), batch)
  // 有新条目落盘 → 「已迁出云端」的 id 集合变了，让缓存下一次重新读
  movedCache = null
}

export function readBatch(batchId: string): MigrateBatch | null {
  if (!isValidBatchId(batchId)) return null
  try {
    const raw = fs.readFileSync(path.join(batchDir(), `${batchId}.json`), 'utf8')
    const parsed = JSON.parse(raw) as MigrateBatch
    if (!Array.isArray(parsed.entries)) return null
    return parsed
  } catch {
    return null
  }
}

/** 全部批次（按时间倒序）。读不出来的文件直接跳过——半截台账不能让整个功能不可用。 */
export function listBatches(): MigrateBatch[] {
  let names: string[] = []
  try {
    names = fs
      .readdirSync(batchDir())
      .filter((n) => n.endsWith('.json') && !n.endsWith('.tmp'))
      .map((n) => n.replace(/\.json$/, ''))
  } catch {
    return []
  }
  const out: MigrateBatch[] = []
  for (const name of names) {
    const batch = readBatch(name)
    if (batch) out.push(batch)
  }
  out.sort((a, b) => (a.startedAt < b.startedAt ? 1 : a.startedAt > b.startedAt ? -1 : 0))
  return out
}

/* ============ 汇总 ============ */

export interface LedgerSummary {
  movedCount: number
  movedBytes: number
  /** 云端已删但本地还没搬成的条数（危险中间态，前端必须显示） */
  stuckCount: number
  /** 所有批次里已删云端的条数 */
  cloudDeletedCount: number
}

export function summarizeLedger(): LedgerSummary {
  let movedCount = 0
  let movedBytes = 0
  let stuckCount = 0
  let cloudDeletedCount = 0
  for (const batch of listBatches()) {
    for (const e of batch.entries) {
      if (e.cloudDeleted) cloudDeletedCount++
      if (e.status === 'moved') {
        movedCount++
        movedBytes += e.size
      } else if (e.cloudDeleted) {
        stuckCount++
      }
    }
  }
  return { movedCount, movedBytes, stuckCount, cloudDeletedCount }
}

/**
 * 「云端已删、本地没搬」的补做表：apply 时这些 id 不再走云端步骤，只补搬迁。
 *
 * 没有这张表，一次搬迁失败会让该视频永久卡住：云端已经没了，
 * 下次预检只会得到「云端未找到」，用户再也没法把它搬进 import/。
 */
export function collectMoveFixups(): Map<number, MigrateLedgerEntry> {
  const out = new Map<number, MigrateLedgerEntry>()
  for (const batch of listBatches()) {
    for (const e of batch.entries) {
      if (e.cloudDeleted && e.status !== 'moved') out.set(e.id, e)
    }
  }
  return out
}

/** 已迁移过的资产 id（前端标「曾迁移」用；只取 moved，避免把失败项也标上） */
export function collectMovedIds(): Set<number> {
  const out = new Set<number>()
  for (const batch of listBatches()) {
    for (const e of batch.entries) if (e.status === 'moved') out.add(e.id)
  }
  return out
}

/**
 * 带缓存的 `collectMovedIds()`。
 *
 * 照片墙每滚一页、每开一次详情都要问「这条是不是从云端迁出来的」，而
 * `collectMovedIds()` 要把台账目录整个读一遍（readdir + 逐份 JSON.parse）。
 * 台账只在迁移执行时变，所以按库缓存；`writeBatch()` 会把它置空。
 */
export function getMovedIds(): Set<number> {
  if (!movedCache || movedCache.dir !== config.cacheDir) {
    movedCache = { dir: config.cacheDir, ids: collectMovedIds() }
  }
  return movedCache.ids
}
