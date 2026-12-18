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
import { libraryPaths } from '../core/libraryRuntime.js'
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

export function batchDir(cacheDir: string = libraryPaths().cacheDir): string {
  return path.join(cacheDir, 'migrate-batches')
}

/** 原子写（.tmp + rename）：并发读不会读到半截 JSON */
function writeJsonAtomic(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8')
  fs.renameSync(tmp, file)
}

/**
 * 台账快照缓存（按 cacheDir 分库隔离）。
 *
 * 同一份目录快照同时派生 summary / movedIds / fixups，避免 `/api/migrate/state`
 * 每 2 秒轮询时把全部批次 JSON 解析 3 遍；账本目录指纹变化（外部新增/删除文件）
 * 或 `writeBatch()` 落盘后整体失效，下一次请求只重新读盘一次。
 */
const ledgerSnapshots = new Map<string, LedgerSnapshot>()

/**
 * 台账目录的「指纹」：目录 mtime + 文件个数。
 *
 * 为什么只靠 `writeBatch()` 失效不够：台账目录里的文件是**别的代码路径**写的
 * （手工补台账、迁移进程被杀后重启、用户自己拷来一份），这些都不会经过本进程的 writeBatch。
 * 不加这一层，进程内的缓存就会一直返回旧值 —— 表现为「明明有 N 条待补搬，界面显示 0 条」。
 * 一次 readdir 的 mtime 读取成本远低于逐份 JSON.parse，足够便宜。
 */
function ledgerStamp(cacheDir: string = libraryPaths().cacheDir): number {
  try {
    const dir = batchDir(cacheDir)
    const files = fs.readdirSync(dir).filter((n) => n.endsWith('.json')).length
    return fs.statSync(dir).mtimeMs + files
  } catch {
    return 0
  }
}

export function writeBatch(batch: MigrateBatch): void {
  if (!isValidBatchId(batch.batchId)) throw new Error(`非法批次 id：${batch.batchId}`)
  writeJsonAtomic(path.join(batchDir(), `${batch.batchId}.json`), batch)
  // 有新条目落盘 → 批次列表与派生集合都变了，下一次请求重新读盘并派生一份新快照
  ledgerSnapshots.clear()
}

function readBatchAt(cacheDir: string, batchId: string): MigrateBatch | null {
  if (!isValidBatchId(batchId)) return null
  try {
    const raw = fs.readFileSync(path.join(batchDir(cacheDir), `${batchId}.json`), 'utf8')
    const parsed = JSON.parse(raw) as MigrateBatch
    if (!Array.isArray(parsed.entries)) return null
    return parsed
  } catch {
    return null
  }
}

export function readBatch(batchId: string): MigrateBatch | null {
  return readBatchAt(libraryPaths().cacheDir, batchId)
}

function readBatchesFromDisk(cacheDir: string): MigrateBatch[] {
  let names: string[] = []
  try {
    names = fs
      .readdirSync(batchDir(cacheDir))
      .filter((n) => n.endsWith('.json') && !n.endsWith('.tmp'))
      .map((n) => n.replace(/\.json$/, ''))
  } catch {
    return []
  }
  const out: MigrateBatch[] = []
  for (const name of names) {
    const batch = readBatchAt(cacheDir, name)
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

export interface LedgerSnapshot {
  stamp: number
  batches: MigrateBatch[]
  summary: LedgerSummary
  movedIds: Set<number>
  fixups: Map<number, MigrateLedgerEntry>
}

function summarizeBatches(batches: MigrateBatch[]): LedgerSummary {
  let movedCount = 0
  let movedBytes = 0
  let cloudDeletedCount = 0
  // 同一 id 可能出现在多个批次里（失败 → 补搬成功）。台账是追加历史，所以这里的每个
  // 计数都必须「按 id 只认最新一条」，否则补搬成功后 stuckCount 还会挂在那里、
  // 而 movedCount 会把同一条视频数两遍（「已迁移 X 个」比实际多）。
  const settled = new Set<number>()
  let stuckCount = 0
  for (const batch of batches) {
    for (const e of batch.entries) {
      if (settled.has(e.id)) continue
      settled.add(e.id)
      if (e.status === 'moved') {
        movedCount++
        movedBytes += e.size
        // 搬成的一定是云端已删过的那条（补搬也记 cloudDeleted=true）
        if (e.cloudDeleted) cloudDeletedCount++
      } else if (e.cloudDeleted) {
        stuckCount++
        cloudDeletedCount++
      }
    }
  }
  return { movedCount, movedBytes, stuckCount, cloudDeletedCount }
}

/**
 * 「云端已删、本地没搬」的补做表（构造快照时一次算好）。
 *
 * 没有这张表，一次搬迁失败会让该视频永久卡住：云端已经没了，
 * 下次预检只会得到「云端未找到」，用户再也没法把它搬进 import/。
 *
 * ⚠️ 必须按**同一个 id 的最新一条记录**判定，不能「任一条非 moved 就算待补搬」：
 * 补搬成功后会写一个新批次（该条 moved），但旧批次里那份 `failed` 仍然留在磁盘上
 * （台账是历史证据，不删改）。只看旧记录的话，补搬完成后红条永远消失不掉，
 * 用户会以为补搬没生效、反复去点。
 *
 * `batches` 已按 startedAt 倒序，所以逛一遍、每个 id 只取第一次见到的即可。
 */
function fixupsFromBatches(batches: MigrateBatch[]): Map<number, MigrateLedgerEntry> {
  const out = new Map<number, MigrateLedgerEntry>()
  const seen = new Set<number>()
  for (const batch of batches) {
    for (const e of batch.entries) {
      if (seen.has(e.id)) continue
      seen.add(e.id)
      if (e.cloudDeleted && e.status !== 'moved') out.set(e.id, e)
    }
  }
  return out
}

/** 已迁移过的资产 id（前端标「曾迁移」用；只取 moved，避免把失败项也标上） */
function movedIdsFromBatches(batches: MigrateBatch[]): Set<number> {
  const out = new Set<number>()
  for (const batch of batches) {
    for (const e of batch.entries) if (e.status === 'moved') out.add(e.id)
  }
  return out
}

function buildLedgerSnapshot(cacheDir: string, stamp: number): LedgerSnapshot {
  const batches = readBatchesFromDisk(cacheDir)
  return {
    stamp,
    batches,
    summary: summarizeBatches(batches),
    movedIds: movedIdsFromBatches(batches),
    fixups: fixupsFromBatches(batches),
  }
}

/**
 * 当前库的台账快照：一次 checkpoint 只读一次目录、解析一次 JSON。
 * 路由/候选列表在单次请求里应复用它，避免各取所需时重复校验指纹。
 */
export function getLedgerSnapshot(): LedgerSnapshot {
  const cacheDir = libraryPaths().cacheDir
  const stamp = ledgerStamp(cacheDir)
  const cached = ledgerSnapshots.get(cacheDir)
  if (cached && cached.stamp === stamp) return cached
  const snapshot = buildLedgerSnapshot(cacheDir, stamp)
  ledgerSnapshots.set(cacheDir, snapshot)
  return snapshot
}

/** 全部批次（按时间倒序，来自缓存快照）。读不出来的文件直接跳过——半截台账不能让整个功能不可用。 */
export function listBatches(): MigrateBatch[] {
  return getLedgerSnapshot().batches
}

export function summarizeLedger(): LedgerSummary {
  return { ...getLedgerSnapshot().summary }
}

export function collectMoveFixups(): Map<number, MigrateLedgerEntry> {
  return new Map(getLedgerSnapshot().fixups)
}

export function collectMovedIds(): Set<number> {
  return new Set(getLedgerSnapshot().movedIds)
}

/**
 * 带缓存的已迁移 id 集合（照片墙 / 搜索按页共享，不必每行读盘）。
 * 台账只在迁移执行时变，所以按库缓存；`writeBatch()` 会把它置空。
 */
export function getMovedIds(): Set<number> {
  return getLedgerSnapshot().movedIds
}

/**
 * 带缓存的待补搬集合（候选列表打「待补搬」标记用）。
 * 与 `getMovedIds()` 共用同一份快照，失效条件完全一致（`writeBatch()` + 目录指纹）。
 */
export function getFixups(): Map<number, MigrateLedgerEntry> {
  return getLedgerSnapshot().fixups
}

/** 待补搬条目的精简视图（给前端展示「哪几条卡住了」，不含路径细节） */
export interface FixupSummary {
  id: number
  filename: string
  size: number
  /** 该条目云端已删的时刻（台账里的 at） */
  at: string
  /** 上次搬迁失败的原因 */
  error?: string
}

export function listFixups(
  limit = 20,
  fixups: ReadonlyMap<number, MigrateLedgerEntry> = getFixups(),
): { total: number; totalBytes: number; items: FixupSummary[] } {
  let totalBytes = 0
  for (const e of fixups.values()) totalBytes += e.size
  const all = [...fixups.values()].sort((a, b) => b.size - a.size)
  return {
    total: all.length,
    totalBytes,
    items: all.slice(0, Math.max(0, limit)).map((e) => ({
      id: e.id,
      filename: e.filename,
      size: e.size,
      at: e.at,
      error: e.error,
    })),
  }
}
