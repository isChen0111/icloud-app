/**
 * icloudpd 云端删除适配：delete-list 的构造与日志解析（纯函数，可单测）
 *
 * 为什么不把这两件事写在 cloudDelete.ts 里：
 *   清单格式和日志文案是「外部黑盒的契约」，任何一个字错了都会导致
 *   「一条都没删」或「删错」，必须在没有 icloudpd、没有网络的情况下就能断言。
 *
 * 清单契约（icloudpd 1.37.0，已核对上游测试与 base.py）：
 *   每行 `FILENAME<TAB>SIZE<TAB>DATE`，严格 Tab 分隔；
 *   DATE 必须是 Unix 秒或**带时区偏移**的 ISO8601（`2026-10-25T16:47:15+08:00` 可以，
 *   `2026-10-25` 会被拒绝，`20261025` 会被当成 Unix 秒）；
 *   1.37.0 新增的 `--delete-list-allow-undated` 本项目不传，DATE 仍必填。
 *   匹配 = 文件名（大小写不敏感）+ 大小 + 日期（容差数分钟）三者同时命中且唯一；
 *   1.37.0 起还支持匹配带 `-<size>` 后缀的文件名（仅当后缀正好等于该资产原始大小时）。
 *
 * 因此：文件名里一旦出现 Tab / 换行，整行就会错位 → 该条必须跳过（不猜、不转义）。
 */
/** 云端删除命令的汇总行解析结果（属于 icloudpd 适配层契约，不属于迁移业务类型） */
export interface CloudDeleteSummary {
  /** dry-run 下是 would_delete，真删时是 deleted */
  deleted: number
  notFound: number
  failed: number
  ambiguous: number
  raw: string
}

/** 一条待删记录（来自 DB，绝不来自前端） */
export interface DeleteEntry {
  id: number
  filename: string
  size: number
  /** 带时区偏移的 ISO8601，与云端资产日期同源 */
  dateTaken: string
}

export interface BuildResult {
  text: string
  /** 真正写进清单的 id（顺序 = 行号顺序，第 1 行对应 ids[0]） */
  ids: number[]
  /** 因为文件名不安全 / 大小或日期非法而跳过的 id */
  skipped: { id: number; filename: string; reason: string }[]
}

/** 文件名是否适合直接写进 Tab 分隔的清单 */
export function isSafeListFilename(name: string): boolean {
  if (!name) return false
  if (/[\t\r\n]/.test(name)) return false
  // 云端日期靠「与 taken_at_local 同源」保证，文件名只做三键之一；含控制字符一律拒绝
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f]/.test(name)) return false
  return true
}

/** 日期是否是可被 icloudpd 接受的形式：取自 DB 的 taken_at_local，只做形态校验 */
export function isUsableCloudDate(iso: string): boolean {
  // 必须带时区偏移（Z 或 ±HH:MM），否则 icloudpd 会按本地时区解释，可能差几小时被拒
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(iso)
}

/**
 * 构造 delete-list 文本。
 *
 * 顺序必须与 `ids` 严格一致，且**不写注释、不写空行**——
 * 只有这样才能用日志里的 `(line N)` 精确反查是哪一条出了问题。
 */
export function buildDeleteList(entries: DeleteEntry[]): BuildResult {
  const lines: string[] = []
  const ids: number[] = []
  const skipped: BuildResult['skipped'] = []
  for (const e of entries) {
    if (!isSafeListFilename(e.filename)) {
      skipped.push({ id: e.id, filename: e.filename, reason: '文件名含制表符或换行，无法安全写入清单' })
      continue
    }
    if (!Number.isInteger(e.size) || e.size <= 0) {
      skipped.push({ id: e.id, filename: e.filename, reason: `文件大小异常（${e.size}）` })
      continue
    }
    if (!isUsableCloudDate(e.dateTaken)) {
      skipped.push({ id: e.id, filename: e.filename, reason: `拍摄时间缺少时区（${e.dateTaken}）` })
      continue
    }
    lines.push(`${e.filename}\t${e.size}\t${e.dateTaken}`)
    ids.push(e.id)
  }
  // 末尾换行：icloudpd 按行读，最后一行没有换行符也可能被读到，但补上更稳
  return { text: lines.length > 0 ? `${lines.join('\n')}\n` : '', ids, skipped }
}

/** 日志单行归类 */
export type ParsedLine =
  | { kind: 'summary'; summary: CloudDeleteSummary }
  | { kind: 'deleted'; name: string; dryRun: boolean }
  | { kind: 'not-found'; line: number }
  | { kind: 'ambiguous'; line: number; candidates: number }
  | { kind: 'failed'; line: number | null; message: string }
  | { kind: 'other' }

const RE_SUMMARY = /delete list summary:\s*(.+)$/i
const RE_DELETED = /(?:\[dry run\]\s*)?(?:would delete|deleted)\s+(.+?)\s+in iCloud(?:\s+library\b)?/i
const RE_NOT_FOUND = /not found in iCloud\s*\(line\s*(\d+)\)/i
const RE_AMBIGUOUS = /ambiguous,?\s*(\d+)\s*assets in iCloud match\s*\(line\s*(\d+)\)/i
const RE_FAILED = /could not delete\s+(.+?)(?::\s*(.*))?$/i
const RE_FAILED_LINE = /\(line\s*(\d+)\)/i

/** 解析汇总行里的 `deleted=1 not_found=0 …`（dry-run 时首项是 would_delete） */
export function parseSummary(text: string): CloudDeleteSummary | null {
  const out: CloudDeleteSummary = { deleted: 0, notFound: 0, failed: 0, ambiguous: 0, raw: text.trim() }
  let seen = false
  for (const part of text.split(/\s+/)) {
    const m = /^([a-z_]+)=(\d+)$/i.exec(part)
    if (!m) continue
    seen = true
    const key = m[1].toLowerCase()
    const value = Number(m[2])
    if (key === 'deleted' || key === 'would_delete') out.deleted = value
    else if (key === 'not_found') out.notFound = value
    else if (key === 'failed') out.failed = value
    else if (key === 'ambiguous') out.ambiguous = value
  }
  return seen ? out : null
}

/** 把一行日志归类 */
export function classifyLine(raw: string): ParsedLine {
  const line = raw.replace(/\r$/, '').trim()
  if (!line) return { kind: 'other' }

  const sum = RE_SUMMARY.exec(line)
  if (sum) {
    const summary = parseSummary(sum[1])
    if (summary) return { kind: 'summary', summary }
  }

  const amb = RE_AMBIGUOUS.exec(line)
  if (amb) return { kind: 'ambiguous', candidates: Number(amb[1]), line: Number(amb[2]) }

  const nf = RE_NOT_FOUND.exec(line)
  if (nf) return { kind: 'not-found', line: Number(nf[1]) }

  const del = RE_DELETED.exec(line)
  if (del) {
    return {
      kind: 'deleted',
      name: del[1].trim().replace(/^["'](.*)["']$/, '$1'),
      dryRun: /dry run/i.test(line),
    }
  }

  if (/could not delete/i.test(line)) {
    const ln = RE_FAILED_LINE.exec(line)
    return { kind: 'failed', line: ln ? Number(ln[1]) : null, message: line.slice(0, 300) }
  }

  return { kind: 'other' }
}

export interface ParsedLog {
  summary: CloudDeleteSummary | null
  /** 按行号归位的失败/未命中/歧义（行号从 1 开始，对应 buildDeleteList 的 ids 下标 +1） */
  byLine: Map<number, { kind: 'not-found' | 'ambiguous' | 'failed'; candidates?: number; message?: string }>
  /** 成功删除（或 dry-run 将删除）的文件名，按日志出现顺序 */
  succeeded: string[]
  failed: string[]
}

/** 解析整段命令输出（stdout 与 stderr 都传进来，顺序不重要） */
export function parseDeleteLog(lines: string[]): ParsedLog {
  const byLine = new Map<
    number,
    { kind: 'not-found' | 'ambiguous' | 'failed'; candidates?: number; message?: string }
  >()
  const succeeded: string[] = []
  const failed: string[] = []
  let summary: CloudDeleteSummary | null = null

  for (const raw of lines) {
    const parsed = classifyLine(raw)
    if (parsed.kind === 'summary') {
      summary = parsed.summary
    } else if (parsed.kind === 'deleted') {
      succeeded.push(parsed.name)
    } else if (parsed.kind === 'not-found') {
      byLine.set(parsed.line, { kind: 'not-found' })
    } else if (parsed.kind === 'ambiguous') {
      byLine.set(parsed.line, { kind: 'ambiguous', candidates: parsed.candidates })
    } else if (parsed.kind === 'failed') {
      failed.push(parsed.message)
      if (parsed.line != null) byLine.set(parsed.line, { kind: 'failed', message: parsed.message })
    }
  }
  return { summary, byLine, succeeded, failed }
}

/**
 * 把「成功删除的文件名」映射回清单行号。
 *
 * 为什么要 FIFO 队列：成功日志只给文件名、不给行号（`Deleted X in iCloud`），
 * 而同一批次里可能有同名文件（不同日期目录、同名不同内容）。日志顺序与清单顺序一致，
 * 所以按「同名队列依次出队」就能一一对上；对不上的（云端改名等异常）宁可留空，
 * 让那条走「未确认」分支而不是被误判成已删。
 */
export function mapSucceededToLines(
  ids: number[],
  listEntries: DeleteEntry[],
  succeeded: string[],
): Set<number> {
  const queues = new Map<string, number[]>()
  listEntries.forEach((e, index) => {
    const key = e.filename.toLowerCase()
    const arr = queues.get(key)
    if (arr) arr.push(index)
    else queues.set(key, [index])
  })
  const hit = new Set<number>()
  for (const name of succeeded) {
    const q = queues.get(name.toLowerCase())
    if (!q || q.length === 0) continue
    const index = q.shift() as number
    hit.add(ids[index])
  }
  return hit
}
