/**
 * 照片库目录指纹：用来判断「这个库自上次完整扫描后有没有发生变化」。
 *
 * 只遍历目录、按媒体扩展名收集相对路径并哈希，**不对文件逐个 stat**：
 *  - 成本从「遍历 + 每文件 stat + 对账/缩略图收尾」降到一次轻量目录遍历；
 *  - 能发现新增、删除、改名（媒体文件集合变化）；
 *  - 发现不了「同名文件原地覆盖」（集合没变；目录 mtime 在 NTFS 上也不会因改文件内容而变），
 *    这类情况由启动扫描 / 手动重新扫描兜底（完整扫描完成后会刷新指纹）。
 *
 * 目录遍历口径与 `core/fsWalk.ts` 一致：跳过隐藏目录；符号链接/目录联接或读不了的目录
 * 一律判定「无法快速判断」（返回 ok:false），让调用方退回完整扫描，绝不因算不出指纹漏扫。
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { mediaKindOf } from '../core/mediaTypes.js'

export const SCAN_FINGERPRINT_KEY = 'scan_fingerprint_v1'

export interface StoredFingerprint {
  v: 1
  hash: string
  mediaFiles: number
  savedAt: number
}

/** 把一组相对路径规范成 `/` 分隔、排序后的稳定哈希（扫描与快速检查共用同一口径） */
export function fingerprintMediaPaths(relPaths: readonly string[]): string {
  const normalized = relPaths.map((p) => p.replace(/\\/g, '/')).sort()
  const hash = crypto.createHash('sha256')
  for (const p of normalized) {
    hash.update(p)
    hash.update('\0')
  }
  return hash.digest('hex')
}

export type QuickFingerprintResult =
  { ok: true; hash: string; mediaFiles: number } | { ok: false; reason: string }

/** 轻量检查：只读目录结构与媒体文件名，不 stat 文件 */
export async function computeMediaPathFingerprint(root: string): Promise<QuickFingerprintResult> {
  const rels: string[] = []

  async function walk(dir: string, relDir: string): Promise<string | null> {
    let entries: fs.Dirent[]
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true })
    } catch (err) {
      return `${relDir || '.'}: ${(err as NodeJS.ErrnoException).code ?? (err as Error).message}`
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.')) continue
        const err = await walk(full, rel)
        if (err) return err
      } else if (entry.isFile()) {
        if (mediaKindOf(full) !== null) rels.push(rel)
      } else if (entry.isSymbolicLink()) {
        // 与 fsWalk 同口径：指向文件的链接按普通文件算；目录链接/读不到的目标不能快判
        let target: fs.Stats | null = null
        try {
          target = await fs.promises.stat(full)
        } catch {
          target = null
        }
        if (target?.isFile()) {
          if (mediaKindOf(full) !== null) rels.push(rel)
        } else {
          return `${rel}: symbolic link`
        }
      }
    }
    return null
  }

  const err = await walk(root, '')
  if (err) return { ok: false, reason: err }
  return { ok: true, hash: fingerprintMediaPaths(rels), mediaFiles: rels.length }
}

export function readStoredFingerprint(db: import('better-sqlite3').Database): StoredFingerprint | null {
  try {
    const row = db.prepare(`SELECT value FROM app_meta WHERE key = ?`).get(SCAN_FINGERPRINT_KEY) as
      { value: string } | undefined
    if (!row) return null
    const parsed = JSON.parse(row.value) as Partial<StoredFingerprint>
    if (parsed.v !== 1 || typeof parsed.hash !== 'string' || typeof parsed.mediaFiles !== 'number') {
      return null
    }
    return {
      v: 1,
      hash: parsed.hash,
      mediaFiles: parsed.mediaFiles,
      savedAt: typeof parsed.savedAt === 'number' ? parsed.savedAt : 0,
    }
  } catch {
    return null
  }
}

export function saveStoredFingerprint(
  db: import('better-sqlite3').Database,
  hash: string,
  mediaFiles: number,
): void {
  // 指纹没变就不写库：稳态扫描的契约是「零写入」（测试用 total_changes 钉死），
  // 不能因为每轮都刷新 savedAt 就破坏它。
  const existing = readStoredFingerprint(db)
  if (existing && existing.hash === hash && existing.mediaFiles === mediaFiles) return
  const payload: StoredFingerprint = { v: 1, hash, mediaFiles, savedAt: Date.now() }
  db.prepare(
    `INSERT INTO app_meta (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(SCAN_FINGERPRINT_KEY, JSON.stringify(payload))
}
