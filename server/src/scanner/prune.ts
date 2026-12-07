/**
 * 清理空的日期目录（`icloud/YYYY/MM/DD`、`import/YYYY/MM/DD`）。
 *
 * 为什么需要：迁移把某个日期里的视频搬走后、删除资产或对齐清理把某个日期的文件删光后，
 * 那个日期目录就永久空着。空目录不影响正确性（`walkDir` 遇到空目录只是 `readdir` 返回空数组，
 * 不报错、不产生孤儿行），也不影响 icloudpd（它下载时自己 `mkdir -p`），
 * 但会在文件管理器里堆成一片，用户看到「怎么一堆空文件夹」会怀疑是不是删坏了。
 *
 * 为什么放在扫描里而不是删除动作里：删除动作只有三处（删资产 / 迁移 / 对齐清理），
 * 覆盖不到「用户在文件管理器里手工删文件」这种程序不知道的情况。扫描是唯一的全量对账点，
 * 一处改动就能兜住全部来源。
 *
 * 安全边界（任何一条不满足就不碰）：
 *   ① 只在 `icloud/` 与 `import/` 两个子树下 —— 库根、缓存目录、用户自建目录一律不动；
 *   ② 相对路径的每一段必须**全是数字**（`YYYY`/`MM`/`DD`），最多三段 ——
 *      `import/待整理`、`icloud/婚礼照片` 这类手工目录永远安全；
 *   ③ 直接 `rmdir`，失败即停 —— 非空目录在 Windows 上返回 ENOTEMPTY，
 *      用「删除失败」代替「先查再删」天然避开「查的时候空、删的时候不空」的竞态；
 *   ④ 删完一级就往上试一级（06 → 09 → 2022），某级失败就停止整条链。
 */

import fs from 'node:fs'
import path from 'node:path'

/** 只在这两个子树下清理（库根下的其它目录都有各自用途） */
const PRUNE_ROOTS = ['icloud', 'import'] as const

/** 是纯数字段（年 / 月 / 日） */
function isDigits(part: string): boolean {
  return part.length > 0 && /^\d+$/.test(part)
}

/**
 * 从 start 开始逐级往上删空目录，直到 base 为止（不含 base）。
 *
 * @param start  起始目录（绝对路径，本轮 walk 时确认为空）
 * @param base   `icloud/` 或 `import/` 的绝对路径，删到它就停
 * @param rmdir  注入点：默认 `fs.rmdirSync`，单测可模拟失败
 * @param onRemoved 每删掉一个目录回调一次（相对库根的 POSIX 路径）
 */
function pruneChain(
  start: string,
  base: string,
  libRoot: string,
  rmdir: (dir: string) => void,
  onRemoved: (rel: string) => void,
): void {
  let cur = start
  // cur.length > base.length：不允许删到 base 本身（icloud/ 与 import/ 必须留着，
  // 扫描与同步都按这两个根找文件，删掉后下次下载还得重建，没有收益只有风险）
  while (cur.length > base.length) {
    const parts = path.relative(base, cur).split(path.sep)
    // 层级超过 YYYY/MM/DD 或出现非数字段 → 不是我们的日期目录，整条链放弃
    if (parts.length > 3 || !parts.every(isDigits)) return
    try {
      rmdir(cur)
    } catch {
      // ENOTEMPTY（同级还有文件）/ EPERM（被占用）/ ENOENT（父级刚被上一轮删掉）
      // 全部视为「到此为止」：再往上删一定会连带删掉不该删的东西
      return
    }
    onRemoved(path.relative(libRoot, cur).replace(/\\/g, '/'))
    cur = path.dirname(cur)
  }
}

/**
 * 清理本轮扫描中发现的空日期目录。
 *
 * @param libRoot    库根绝对路径
 * @param emptyDirs  本轮 walkDir 收集到的空目录（绝对路径），只处理落在 icloud/ 与 import/ 下的
 * @returns          实际删掉的目录（相对库根，`/` 分隔），供日志输出
 */
export function pruneEmptyDateDirs(
  libRoot: string,
  emptyDirs: string[],
  rmdir: (dir: string) => void = (dir) => fs.rmdirSync(dir),
): string[] {
  if (emptyDirs.length === 0) return []

  const roots = PRUNE_ROOTS.map((name) => path.join(libRoot, name))
  // 深的先处理：先删 `2022/09/06`，父级 `2022/09` 才可能在本轮里变空并被顺手删掉。
  // 不排序的话父级会先被尝试（非空失败），随后子级删掉也没人再试父级。
  const candidates = [...emptyDirs].sort((a, b) => b.length - a.length)

  const removed: string[] = []
  for (const dir of candidates) {
    // 必须落在某个白名单根**内部**（用 `根 + 分隔符` 前缀判断，
    // 避免 `icloud-backup` 这种同名前缀被误判为 `icloud/` 下）
    const base = roots.find((r) => dir.startsWith(r + path.sep))
    if (!base) continue
    pruneChain(dir, base, libRoot, rmdir, (rel) => removed.push(rel))
  }
  return removed
}
