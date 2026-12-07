/**
 * 视频迁移：目标占用判定（纯函数）
 *
 * 这条规则决定「一条视频能不能迁」，所以单独抽出来钉进单测 —— 它以前写在 index.ts 里，
 * 而 index.ts 会 import scanner / icloudpd，没法在无副作用的情况下断言。
 *
 * 口径（2026-12-07 用户定稿）：
 *   目标不存在                     → ok
 *   **大小相同**                   → target-exists-same（同一份的概率极高）
 *     其中 mtime 差 >1ms            → 仍是 same，但原因里说明「时间戳不同」
 *   大小不同                       → target-exists-diff（同名不同内容，绝不覆盖）
 *
 * 为什么「同大小」就够、不再要求 mtime 一致：
 *   从「最近删除」恢复后重新下载的那份，文件名与字节数都和当初搬走的一模一样，
 *   但 icloudpd 重新落盘时会按资产时间戳重设 mtime，可能差几毫秒到几秒。
 *   旧规则（size + mtime 都要一致）会把这种情况标成「内容不同」——文案误导，
 *   而实际上就是同一份。视频同名 + 字节数完全相同，几乎不可能是不同内容；
 *   mtime 差异只说明「来源不同」，作为备注写出来即可。
 */
import type { VerdictKind } from './types.js'

export interface TargetStat {
  size: number
  mtimeMs: number
}

export interface TargetVerdict {
  kind: Extract<VerdictKind, 'ok' | 'target-exists-same' | 'target-exists-diff'>
  detail?: string
}

/** mtime 比较容差：与 import/conflict.ts 同源（Windows 保留时间戳按 100ns 单位进位） */
const MTIME_TOLERANCE_MS = 1

/**
 * @param stat      目标路径的 stat（不存在传 null）
 * @param fileSize  源文件字节数（来自 DB）
 * @param mtimeMs   源文件 mtime（来自 DB，可为 null）
 */
export function classifyTarget(
  stat: TargetStat | null,
  fileSize: number,
  mtimeMs: number | null,
): TargetVerdict {
  if (!stat) return { kind: 'ok' }

  if (stat.size !== fileSize) {
    return {
      kind: 'target-exists-diff',
      detail: `导入目录已有同名文件但大小不同（${stat.size} 字节，本机这份 ${fileSize} 字节）。不改名以免影响已有记录。`,
    }
  }

  const sameMtime =
    mtimeMs == null || Math.abs(Math.trunc(stat.mtimeMs) - Math.trunc(mtimeMs)) <= MTIME_TOLERANCE_MS

  return {
    kind: 'target-exists-same',
    // 只说事实，不说「怎么处置」：处置指引由界面统一说一次（见 VideoMigrateDialog 的需处理区脚注），
    // 否则每条都重复一遍长文案，列表会被撑散。
    detail: sameMtime
      ? '导入目录已有同名同大小文件（就是当初迁走的那份）'
      : '导入目录已有同名同大小文件，但时间戳不同（可能是从「最近删除」恢复后重新下载的那份）',
  }
}
