/**
 * 删除资产时的磁盘操作与「哪些行可以删」的判定（阶段 3-7 从 routes/assets.ts 抽出）
 *
 * 这三个函数是数据安全的分水岭：判错一次就是「DB 行没了、文件还在」，
 * 下次扫描会以新 id 把文件复活，用户看到的是「删了又回来」。
 * 放在 domain 层，单测可以直接钉住，不必起 Fastify。
 */
import fs from 'node:fs'
import path from 'node:path'

/**
 * 删除单个资产的磁盘源文件（主文件 + 实况视频），返回未能删除的文件清单。
 *
 * - ENOENT（文件本来就不在）视为删除成功：用户手动删过 / 上次删了一半，都不该阻塞记录清理
 * - 其他错误（EPERM 占用、权限不足）原样报告，调用方据此**保留该资产的 DB 行**（R-15）
 *
 * 抽成独立函数并允许注入 unlink，便于单测模拟"文件被占用"而无需真的锁文件。
 */
export function unlinkAssetFiles(
  root: string,
  assetId: number,
  rels: (string | null)[],
  unlink: (p: string) => void = (p) => fs.unlinkSync(p),
): { id: number; path: string; code: string }[] {
  const failed: { id: number; path: string; code: string }[] = []
  for (const rel of rels) {
    if (!rel) continue
    try {
      unlink(path.join(root, rel))
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? 'UNKNOWN'
      if (code === 'ENOENT') continue
      failed.push({ id: assetId, path: rel, code })
    }
  }
  return failed
}

/** 过滤出「文件已处理干净、可以删 DB 行」的资产（R-15 的另一半不变量） */
export function filterDeletable<T extends { id: number }>(rows: T[], failedIds: Set<number>): T[] {
  return rows.filter((r) => !failedIds.has(r.id))
}

/**
 * 决定「哪些资产的 DB 行可以删」——**两个条件缺一不可**：
 *   ① 在 `allowed` 里：云端已确认删除，或本来就是 import 组
 *   ② 不在 `unlinkFailedIds` 里：本地文件确实处理干净了
 *
 * 为什么单独抽成函数而不是在路由里过滤两次：
 *   这里是数据安全的分水岭，也是最容易被改坏的一行。抽出来才能用单测钉死：
 *   「云端没删成的条目，即使 unlink 阶段被跳过（因此不在 unlinkFailedIds 里），
 *    也绝不能进 deletable」。
 *   2026-12-09 的实测事故就是漏了 ①：云端失败 → 跳过 unlink → 不在 unlinkFailedIds
 *   → 被判成可删 → DB 行被删而磁盘文件还在 → 文件变孤儿，下次扫描以新 id 复活。
 */
export function selectDeletable<T extends { id: number }>(
  rows: T[],
  allowed: Set<number>,
  unlinkFailedIds: Set<number>,
): T[] {
  return filterDeletable(
    rows.filter((r) => allowed.has(r.id)),
    unlinkFailedIds,
  )
}
