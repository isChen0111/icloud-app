/**
 * 跨业务共享的文件系统操作（导入、迁移等共用）
 *
 * 这些能力只依赖 Node 文件系统 API，不依赖任何业务状态或数据库：
 *   - `copyAtomically`：先写同目录 `.part`，再原子 rename 到正式名
 *   - `moveFileCrossSafe`：同盘 rename，跨盘时「原子复制 → 删除源文件」
 *
 * 放在 core 层是为了让迁移、导入等业务都能复用，而不必反向 import 对方模块。
 */
import fs from 'node:fs'

/** 同目录临时名：`.part` 后缀不会被 scanner 当媒体文件（扩展名不在白名单里） */
function partPath(targetPath: string): string {
  return `${targetPath}.${process.pid}-${Math.random().toString(36).slice(2, 8)}.part`
}

/**
 * 跨盘安全移动：同盘走 rename（原子、快）；跨盘 rename 抛 EXDEV 时
 * 「拷到 .part → rename 到正式名 → 最后删源」。
 *
 * 审查 C-07：旧实现在 EXDEV 分支用 `copyFile`，它**不保留 mtime**（与 `fs.cp` 不同）。
 * 无 EXIF 的 HEIC/PNG/视频归置后日期只能靠 mtime 兜底，mtime 丢了就变成「今天」，
 * 判重键（size+mtime）跟着失效，重复导入会多出 (n) 副本。
 *
 * 审查 C-09：直接写正式文件名不原子——拷一半失败/取消/断电会在正式路径上留截断文件，
 * 紧接着的 runScan 会把它当正常资产入库（照片墙上出现永远打不开的图）。
 * 所以先写同目录 `.part`，再 rename（同分区原子）。
 *
 * 顺序上「先删源还是先落位」也有讲究：rename 成功之后才 unlink 源文件，
 * 任何一步失败都不会出现「源已删、副本没落位」的丢文件情形。
 */
export async function moveFileCrossSafe(src: string, dst: string): Promise<void> {
  try {
    await fs.promises.rename(src, dst)
    return
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err
  }
  const tmp = partPath(dst)
  try {
    // preserveTimestamps：与 copy 模式保持一致（C-07）
    await fs.promises.cp(src, tmp, { preserveTimestamps: true })
    await fs.promises.rename(tmp, dst)
  } catch (err) {
    await fs.promises.rm(tmp, { force: true }).catch(() => {})
    throw err
  }
  await fs.promises.unlink(src)
}

/**
 * 原子复制：先写同目录 .part 再 rename（审查 C-09）。
 * 失败时清掉 .part，正式路径上不会出现半写文件。
 *
 * 导出供单测直接验证「mtime 保留 + 失败不留半成品」两条契约；
 * cross-device move 分支用的是同一套（`fs.cp` + rename），只是多了 unlink 源。
 */
export async function copyAtomically(src: string, dst: string): Promise<void> {
  const tmp = partPath(dst)
  try {
    // preserveTimestamps 是关键：保留源 mtime，让无 EXIF 文件后续 runScan 的 mtime 兜底日期正确
    await fs.promises.cp(src, tmp, { preserveTimestamps: true })
    await fs.promises.rename(tmp, dst)
  } catch (err) {
    await fs.promises.rm(tmp, { force: true }).catch(() => {})
    throw err
  }
}
