/**
 * 目录遍历（阶段 2-5 从 scanner/index.ts 抽出）
 *
 * 抽出的原因不是「代码重复」，而是**它定义了口径**：哪些目录要算遍历不完整、
 * 哪些文件要收录。这个口径决定了删除对账敢不敢删孤儿（R-03），
 * 放在 scanner 里时，import 只能「隔着模块」复用，改一处要担心另一处。
 *
 * 行为与抽出前逐行一致（原来的测试原样通过）：
 *  - 隐藏目录跳过（文件不跳过，由调用方按扩展名筛）
 *  - 符号链接 / Windows 目录联接：指向普通文件的收录，指向目录或目标不可读的记入 errors
 *  - readdir 失败记入 errors 并继续（不中断整体遍历）
 *  - 空目录单独收集，供扫描收尾清理
 */
import fs from 'node:fs'
import path from 'node:path'
import PQueue from 'p-queue'
import { resourceProfile } from './resources.js'

export interface WalkResult {
  files: string[]
  errors: string[]
  /**
   * `readdir` 返回 0 项的目录（绝对路径）。
   *
   * 顺带记录而不是事后二次遍历：遍历时本来就知道子项个数，收集的成本是零；
   * 事后再扫一遍目录树要多付一次全库 walk（万级目录）。
   * 扫描收尾用它清理空的日期目录，见 `scanner/prune.ts`。
   */
  emptyDirs: string[]
}

/**
 * 递归遍历目录，保留已读文件并报告任何未能读取的目录。
 * 目录读取失败不会中断入库，但扫描结果不完整时不能用于删除对账。
 *
 * 「不完整」有三种来源，都必须计入 errors（R-03 修复）：
 *   ① readdir 失败（权限 / 文件被占用 / 目录刚被删）
 *   ② 符号链接或 Windows 目录联接：Dirent 的 isDirectory()/isFile() 都是 false，
 *      旧实现两个分支都不进 → 既不递归也不报错，其下资产会被删除对账判为孤儿
 *   ③ 链接目标不可读（stat 失败）
 * 本函数与 statSync 失败的白名单（见 scanner 的 runScan）共同保证：
 * 只有「明确确认已消失」的文件才会被删除对账清理。
 */
export async function walkDir(dir: string): Promise<WalkResult> {
  const result: WalkResult = { files: [], errors: [], emptyDirs: [] }
  let entries: fs.Dirent[]
  try {
    // R-19：原实现用 readdirSync，整库遍历期间事件循环被完全占满，端口还没 listen 时
    // 前端表现为「后端没起来」；改 fs.promises 后每次目录读取都会让出主线程。
    entries = await fs.promises.readdir(dir, { withFileTypes: true })
  } catch (err) {
    result.errors.push(`${dir}: ${(err as NodeJS.ErrnoException).code ?? (err as Error).message}`)
    return result
  }
  if (entries.length === 0) result.emptyDirs.push(dir)
  for (const entry of entries) {
    if (entry.name.startsWith('.') && entry.isDirectory()) continue // 忽略隐藏目录；文件再由媒体扩展名筛选
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      const child = await walkDir(full)
      result.files.push(...child.files)
      result.errors.push(...child.errors)
      result.emptyDirs.push(...child.emptyDirs)
    } else if (entry.isFile()) {
      result.files.push(full)
    } else if (entry.isSymbolicLink()) {
      // 符号链接 / Windows 目录联接：Dirent 的 isDirectory()/isFile() 都为 false。
      // 目录链接不跟随（避免环路与越界读到库外），但必须记入 errors → 本轮跳过删除对账；
      // 指向普通文件的链接正常收录（后续 sharp/ExifTool 读取时由操作系统跟随）。
      let linkStat: fs.Stats | null = null
      try {
        linkStat = await fs.promises.stat(full)
      } catch {
        linkStat = null
      }
      if (linkStat?.isFile()) {
        result.files.push(full)
      } else {
        const kind = linkStat?.isDirectory() ? '→ directory' : '（目标不可读）'
        result.errors.push(`${full}: symbolic link ${kind}`)
      }
    }
  }
  return result
}

export interface WalkDirPoolOptions {
  /** 同时处理的目录数（默认 16）；目录遍历本身是 I/O 等待，串行会让 CPU 大量空转 */
  concurrency?: number
  /**
   * 每发现一个普通文件时同步回调（指向普通文件的符号链接也会回调，并带上已取到的 stat）。
   *
   * 扫描收集阶段用它把「文件 stat」与「目录遍历」重叠起来：回调里只应把任务放进队列，
   * 不要在回调里 await 或做重活，否则会占住目录 worker。
   */
  onFile?: (full: string, knownStat?: fs.Stats) => void
}

/**
 * `walkDir` 的并发版本：遍历口径与 `walkDir` 完全一致（隐藏目录跳过、符号链接不跟随目录、
 * readdir 失败写 errors 并继续、空目录记入 emptyDirs），只是目录读取并发执行，且可在发现
 * 文件时同步回调。
 *
 * 为什么单独放一个函数而不是直接改 `walkDir`：`walkDir` 被导入链路复用，顺序与默认行为
 * 要保持原样；收集阶段需要的是「边遍历边 stat」，由调用方通过 onFile 控制。
 * `files` / `errors` / `emptyDirs` 在并发下不保证顺序，调用方如依赖顺序需自行排序。
 */
export async function walkDirPool(dir: string, options: WalkDirPoolOptions = {}): Promise<WalkResult> {
  const result: WalkResult = { files: [], errors: [], emptyDirs: [] }
  const queue = new PQueue({
    concurrency: Math.max(1, Math.floor(options.concurrency ?? resourceProfile.scan.walkConcurrency)),
  })
  let failure: unknown = null

  const enqueueDir = (current: string): void => {
    if (failure) return
    void queue
      .add(async () => {
        let entries: fs.Dirent[]
        try {
          entries = await fs.promises.readdir(current, { withFileTypes: true })
        } catch (err) {
          result.errors.push(`${current}: ${(err as NodeJS.ErrnoException).code ?? (err as Error).message}`)
          return
        }
        if (entries.length === 0) result.emptyDirs.push(current)
        for (const entry of entries) {
          if (entry.name.startsWith('.') && entry.isDirectory()) continue
          const full = path.join(current, entry.name)
          if (entry.isDirectory()) {
            enqueueDir(full)
          } else if (entry.isFile()) {
            result.files.push(full)
            options.onFile?.(full)
          } else if (entry.isSymbolicLink()) {
            let linkStat: fs.Stats | null = null
            try {
              linkStat = await fs.promises.stat(full)
            } catch {
              linkStat = null
            }
            if (linkStat?.isFile()) {
              result.files.push(full)
              options.onFile?.(full, linkStat)
            } else {
              const kind = linkStat?.isDirectory() ? '→ directory' : '（目标不可读）'
              result.errors.push(`${full}: symbolic link ${kind}`)
            }
          }
        }
      })
      .catch((err) => {
        failure ??= err
      })
  }

  enqueueDir(dir)
  await queue.onIdle()
  if (failure) throw failure
  return result
}
