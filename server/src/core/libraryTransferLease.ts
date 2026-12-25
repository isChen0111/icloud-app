/**
 * 照片库搬运租约（per-library transfer lease）。
 *
 * 同步下载与导入（本机迁移 / 上传）都会改写同一个库目录，并各自驱动 watcher 模式、
 * 增量登记与收尾扫描；两者并行会互相覆盖 watcher 模式、漏登记、让任务状态错乱。
 * 因此把它们视为同一类「库搬运」写者，在领域层按 libraryId 做原子互斥：
 *   - 同一库同一时刻只允许一个持有者（sync 或 import）；
 *   - 已有持有者时立即拒绝（不排队），由调用方返回 409 文案；
 *   - 持有者必须覆盖完整生命周期（上传从开始接收文件流前就占住，直到流水线终态）；
 *   - 不同库互不影响；后续 migrate / clouddiff 若也需要独占库目录，可直接复用本模块。
 */
export type LibraryTransferKind = 'sync' | 'import'

export interface LibraryTransferLease {
  readonly libraryId: number
  readonly kind: LibraryTransferKind
  /** 幂等释放：只有仍持有该库租约的原持有者才能删掉记录 */
  release: () => void
}

export type AcquireLibraryTransferResult =
  { ok: true; lease: LibraryTransferLease } | { ok: false; heldBy: LibraryTransferKind }

interface LeaseRecord {
  kind: LibraryTransferKind
  token: symbol
}

const activeLeases = new Map<number, LeaseRecord>()

/** 原子获取某库的搬运租约；已被占用时返回当前持有者类型 */
export function acquireLibraryTransfer(
  libraryId: number,
  kind: LibraryTransferKind,
): AcquireLibraryTransferResult {
  const existing = activeLeases.get(libraryId)
  if (existing) return { ok: false, heldBy: existing.kind }

  const token = Symbol(`${kind}:${libraryId}`)
  activeLeases.set(libraryId, { kind, token })
  let released = false
  return {
    ok: true,
    lease: {
      libraryId,
      kind,
      release: () => {
        if (released) return
        released = true
        const current = activeLeases.get(libraryId)
        if (current?.token === token) activeLeases.delete(libraryId)
      },
    },
  }
}

/** 仅供测试与诊断：当前库的持有者类型（无持有者返回 null） */
export function libraryTransferHolder(libraryId: number): LibraryTransferKind | null {
  return activeLeases.get(libraryId)?.kind ?? null
}

/** 统一的冲突文案（面向普通用户，不暴露内部租约概念） */
export function transferConflictMessage(requested: LibraryTransferKind, heldBy: LibraryTransferKind): string {
  if (requested === 'sync') {
    return heldBy === 'import'
      ? '照片导入进行中，请等待完成或取消后再同步'
      : '已有同步任务在执行中，请等待或取消'
  }
  return heldBy === 'sync'
    ? '同步任务执行中，请先等待完成或取消后再导入'
    : '已有导入任务执行中，请等待完成或取消'
}

/** 测试清理：清空所有租约（避免单测之间残留） */
export function resetLibraryTransferLeasesForTest(): void {
  activeLeases.clear()
}
