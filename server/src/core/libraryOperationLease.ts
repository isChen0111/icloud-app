/**
 * 照片库操作租约（per-library operation lease）。
 *
 * 同步下载、导入（本机迁移 / 上传）、视频迁移、云端对齐都会改写同一个库目录、
 * 共用该库 iCloud 会话（cookie 目录）或驱动扫描/监听状态，彼此并行会互相覆盖、
 * 漏登记或让任务状态错乱。因此它们统一视为同一类「库操作」写者，在领域层按
 * libraryId 做原子互斥：
 *   - 同一库同一时刻只允许一个持有者（sync / import / migrate / clouddiff）；
 *   - 已有持有者时立即拒绝（不排队），由调用方返回 409 文案；
 *   - 持有者必须覆盖完整生命周期（上传从开始接收文件流前就占住，直到流水线终态；
 *     迁移/云端对齐从返回受理结果前占住，直到后台任务收尾或同步清理结束）；
 *   - 不同库互不影响。
 *
 * 业务仍应保留路由层的只读状态检查（用于尽早给出友好提示）；本租约是最终正确性守卫，
 * 即使某个路由入口漏查状态，也会在领域层被原子拒绝。
 */
export type LibraryOperationKind = 'sync' | 'import' | 'migrate' | 'clouddiff'

export interface LibraryOperationLease {
  readonly libraryId: number
  readonly kind: LibraryOperationKind
  /** 幂等释放：只有仍持有该库租约的原持有者才能删掉记录 */
  release: () => void
}

export type AcquireLibraryOperationResult =
  { ok: true; lease: LibraryOperationLease } | { ok: false; heldBy: LibraryOperationKind }

interface LeaseRecord {
  kind: LibraryOperationKind
  token: symbol
}

const activeLeases = new Map<number, LeaseRecord>()

/** 原子获取某库的操作租约；已被占用时返回当前持有者类型 */
export function acquireLibraryOperation(
  libraryId: number,
  kind: LibraryOperationKind,
): AcquireLibraryOperationResult {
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
export function libraryOperationHolder(libraryId: number): LibraryOperationKind | null {
  return activeLeases.get(libraryId)?.kind ?? null
}

const HELD_TEXT: Record<LibraryOperationKind, string> = {
  sync: '同步任务执行中',
  import: '照片导入进行中',
  migrate: '视频迁移执行中',
  clouddiff: '云端对齐检查执行中',
}

const REQUEST_ACTION: Record<LibraryOperationKind, string> = {
  sync: '同步',
  import: '导入',
  migrate: '迁移',
  clouddiff: '对比',
}

const SAME_KIND_TEXT: Record<LibraryOperationKind, string> = {
  sync: '已有同步任务在执行中，请等待或取消',
  import: '已有导入任务执行中，请等待完成或取消',
  migrate: '已有迁移任务在执行，请等待完成或停止',
  clouddiff: '已有对比任务在执行，请等待完成或取消',
}

/** 统一的冲突文案（面向普通用户，不暴露内部租约概念） */
export function operationConflictMessage(
  requested: LibraryOperationKind,
  heldBy: LibraryOperationKind,
): string {
  if (requested === heldBy) return SAME_KIND_TEXT[requested]
  const action = REQUEST_ACTION[requested]
  switch (heldBy) {
    case 'sync':
      return `${HELD_TEXT.sync}，请先等待完成或取消后再${action}`
    case 'import':
      return `${HELD_TEXT.import}，请等待完成或取消后再${action}`
    case 'migrate':
      return `${HELD_TEXT.migrate}，请先等待完成或停止后再${action}`
    case 'clouddiff':
      return `${HELD_TEXT.clouddiff}，请等待完成或取消后再${action}`
  }
}

/** 测试清理：清空所有租约（避免单测之间残留） */
export function resetLibraryOperationLeasesForTest(): void {
  activeLeases.clear()
}
