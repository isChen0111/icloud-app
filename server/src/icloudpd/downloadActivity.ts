/**
 * 下载目录里的临时文件活动快照（看门狗用）
 *
 * icloudpd 先把内容写到下载目录内同级的 `<校验值>.part`，完整后再 rename 成目标文件。
 * Windows 上打开中的文件持续写入不会触发 `fs.watch` 的 change 事件（实测只在创建/关闭时
 * 通知），所以看门狗不猜日志里的路径，而是直接扫描下载目录里 `.part` 文件的最新修改时间：
 * 只要最近还有 `.part` 在写入，就说明下载进程有实际进展，不依赖 icloudpd 日志格式与路径截断。
 *
 * `DOWNLOAD_PART_SUFFIX` 来自 icloudpd 默认的 `--temp-suffix`（1.36.2 为 `.part`，项目未覆盖）；
 * 升级 icloudpd 时若上游改变临时文件命名，需要同步调整这里并核对升级清单。
 */
import fs from 'node:fs'
import path from 'node:path'

export const DOWNLOAD_PART_SUFFIX = '.part'

export interface DownloadPartsSnapshot {
  count: number
  totalSize: number
  /** 各 .part 文件 mtime 的最大值（本地毫秒时间戳）；没有临时文件时为 null */
  newestMtimeMs: number | null
}

const EMPTY: DownloadPartsSnapshot = { count: 0, totalSize: 0, newestMtimeMs: null }

/**
 * 递归扫描下载目录里的 `.part` 临时文件。
 * 扫描只读目录项并 stat 命中的 `.part`；目录不存在、权限错误等一律按「没有活动」降级，
 * 不影响看门狗其它信号（日志活动）。
 */
export function scanDownloadParts(root: string): DownloadPartsSnapshot {
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(root, { recursive: true, withFileTypes: true })
  } catch {
    return { ...EMPTY }
  }

  let count = 0
  let totalSize = 0
  let newestMtimeMs: number | null = null
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(DOWNLOAD_PART_SUFFIX)) continue
    const dir = entry.parentPath || root
    const absPath = path.join(dir, entry.name)
    try {
      const st = fs.statSync(absPath)
      count += 1
      totalSize += st.size
      if (newestMtimeMs === null || st.mtimeMs > newestMtimeMs) newestMtimeMs = st.mtimeMs
    } catch {
      // 扫描与下载完成 rename 同时发生时文件可能刚好消失：忽略这一项即可
    }
  }
  return { count, totalSize, newestMtimeMs }
}
