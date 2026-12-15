/**
 * 本机副本可信度校验 —— 「删云端」唯一的前置安全条件。
 *
 * 为什么值得抽成一个独立件：判断完全一样，但 2026-12 之前只有视频迁移做了，
 * 照片墙删除没有（P0-1）。少的那一处会走成这样：照片盘没挂载 → DB 行还在 →
 * 照片墙照常显示缩略图（缩略图在 server/cache）→ 用户勾「同时删云端」→
 * 云端删掉 → 本地 unlink 抛 ENOENT 被当成「本来就不在 = 删除成功」→ DB 行清掉
 * → 30 天后云端与本地都没有这份文件。所以校验不是「多一层保险」，是这条链路的前提。
 *
 * 判据只有三条，少一条都不成立：
 *   在不在  —— 盘没挂载、文件被移走
 *   大小对  —— 文件被截断、或换成另一个同名的
 *   mtime 对 —— 扫描之后被别的软件改写过
 * 只比「存在」，截断的文件照样删云端；只比大小，同尺寸替换照样删云端。
 *
 * 1ms 容差与 import/conflict.ts 同源：Windows 保留时间戳按 100ns 单位进位，
 * 直接用 `!==` 会把「刚复制完」的文件判成变化过。
 *
 * **它证明的是「没被换掉」，不是「内容没坏」。** 三条判据全来自元数据：同尺寸、
 * mtime 也没变的静默损坏（坏道、位翻转）一样能通过。不上内容哈希是算过账的——
 * 按本库量级（万级文件、百 GB）首次全量 SHA-256 受磁盘读限制要半小时以上，
 * 删除前现算更不可接受；而真出现那种损坏时文件还在盘上，不会造成「云端与本地
 * 同时没有」，而那正是这一层唯一要防的后果。所以这里叫**变更检测**，不叫完整性校验。
 */
import fs from 'node:fs'

export interface LocalExpectation {
  /** 绝对路径 */
  absPath: string
  /** 索引里记的字节数（`assets.file_size` / `AssetForMigrate.file_size`） */
  size: number
  /**
   * 索引里记的 mtime（毫秒）。`null` / `undefined` 表示索引没记这一项，
   * 此时只校验「存在 + 大小」——老库确实可能有没回填 mtime 的行，
   * 不能因此把整批删除卡死。
   */
  mtime?: number | null
}

export type LocalVerdict = { ok: true } | { ok: false; reason: string }

/** stat 注入点：单测不碰真实磁盘 */
export type StatFn = (absPath: string) => fs.Stats

export function verifyLocalFile(exp: LocalExpectation, statFn: StatFn = (p) => fs.statSync(p)): LocalVerdict {
  let st: fs.Stats
  try {
    st = statFn(exp.absPath)
  } catch {
    return { ok: false, reason: '本机文件不存在（可能未挂载、已被移动或删除）' }
  }
  // 目录/链接占了这个路径时，后面的 size 比较毫无意义，直接判不可信
  if (typeof st.isFile === 'function' && !st.isFile()) {
    return { ok: false, reason: '本机这个路径已不是文件' }
  }
  if (st.size !== exp.size) {
    return { ok: false, reason: `本机文件大小已变（索引 ${exp.size} → 实际 ${st.size}）` }
  }
  if (exp.mtime != null && Math.abs(Math.trunc(st.mtimeMs) - Math.trunc(exp.mtime)) > 1) {
    return { ok: false, reason: '本机文件在扫描后被修改过，请先重新扫描' }
  }
  return { ok: true }
}
