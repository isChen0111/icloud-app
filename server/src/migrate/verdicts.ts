/**
 * 视频迁移：预检结论缓存（按 assetId）
 *
 * 为什么要按 id 缓存，而不是「一次预检 = 一份报告」：
 *   用户勾选是随时变化的。如果结论只属于「上一次那批」，取消一个就得整批重跑，
 *   再勾回来又要再跑一遍 —— 而每次云端核对都要启动一次 icloudpd（固定 9 秒）。
 *   按 id 存之后：取消/加选只影响「已选 ∩ 结论」的展示，只有**从没核对过**的 id
 *   才需要真的去云端跑一趟。
 *
 * 为什么要有 TTL：
 *   结论是某一时刻的云端快照。缓存太久会拿「半小时前还在」去删，虽然 icloudpd 侧
 *   三键匹配仍然兜底（对不上就 not_found，不会误删），但会让失败率虚高。60 分钟是
 *   权衡：一批迁移通常几分钟内完成，跨小时的操作重新核对一次也合理。
 *
 * 为什么库切换要整体清空：
 *   assetId 是**库内自增**，A 库的 11557 在 B 库是另一条资产。不清就会出现
 *   「拿 A 库的可迁移结论去删 B 库的文件」——这是本功能最不能出的错。
 */
import type { VerdictKind } from './types.js'
import { createScopedState, currentStateKey } from '../core/scopedState.js'

/** 结论有效期（毫秒） */
export const VERDICT_TTL_MS = 60 * 60 * 1000

export interface VerdictRecord {
  kind: VerdictKind
  detail?: string
  /** 判定时刻（epoch ms） */
  at: number
  /** 该结论来自哪一次云端核对（纯诊断用，不再作为 apply 的准入条件） */
  runId: string
}

export interface VerdictView {
  id: number
  kind: VerdictKind
  detail?: string
  at: number
}

/** 纯数据容器：不含 IO、不认库，便于单测 */
export class VerdictStore {
  private map = new Map<number, VerdictRecord>()
  private libraryId = 0
  private updatedAt: number | null = null

  /** 绑定库；库变了就整体丢弃（assetId 是库内自增，跨库没有意义） */
  bindLibrary(libraryId: number): void {
    if (this.libraryId === libraryId) return
    this.map.clear()
    this.libraryId = libraryId
    this.updatedAt = null
  }

  clear(): void {
    this.map.clear()
    this.updatedAt = null
  }

  get currentLibraryId(): number {
    return this.libraryId
  }

  get lastUpdatedAt(): number | null {
    return this.updatedAt
  }

  set(id: number, rec: VerdictRecord): void {
    this.map.set(id, rec)
    this.updatedAt = rec.at
  }

  /** 新鲜结论；过期视为没有（不回删，等下次写入或快照时自然淘汰） */
  getFresh(id: number, now: number = Date.now()): VerdictRecord | null {
    const rec = this.map.get(id)
    if (!rec) return null
    return now - rec.at <= VERDICT_TTL_MS ? rec : null
  }

  /** 这批 id 里哪些已经有新鲜结论（用于跳过云端核对） */
  freshIds(ids: number[], now: number = Date.now()): number[] {
    return ids.filter((id) => this.getFresh(id, now) != null)
  }

  /** 这批 id 里哪些还没有新鲜结论（需要真的去云端核对） */
  missingIds(ids: number[], now: number = Date.now()): number[] {
    return ids.filter((id) => this.getFresh(id, now) == null)
  }

  /** 快照（丢弃过期项）；供前端重开窗口时恢复徽标 */
  snapshot(now: number = Date.now()): VerdictView[] {
    const out: VerdictView[] = []
    for (const [id, rec] of this.map) {
      if (now - rec.at > VERDICT_TTL_MS) continue
      out.push({ id, kind: rec.kind, detail: rec.detail, at: rec.at })
    }
    return out
  }

  /** 统计（给 /state 的轻量摘要，不带逐条明细） */
  counts(now: number = Date.now()): { ok: number; bad: number; total: number } {
    let ok = 0
    let bad = 0
    for (const rec of this.map.values()) {
      if (now - rec.at > VERDICT_TTL_MS) continue
      if (rec.kind === 'ok') ok++
      else bad++
    }
    return { ok, bad, total: ok + bad }
  }
}

/** 每个库独立的结论仓库（assetId 是库内自增，跨库绝不能共用同一份缓存） */
const verdictStores = createScopedState<VerdictStore>(() => new VerdictStore())

/**
 * 进程内按库单例（上下文感知 Proxy）。
 * 同一次请求/任务通过 ALS 绑定到所属库，读写自然落到该库自己的 VerdictStore；
 * 方法需要绑定真实实例，避免 Proxy 作为 this 访问不到私有字段。
 */
export const verdictStore: VerdictStore = new Proxy({} as VerdictStore, {
  get(_t, prop) {
    const store = verdictStores.get(currentStateKey())
    const value = Reflect.get(store as object, prop)
    return typeof value === 'function' ? value.bind(store) : value
  },
  set(_t, prop, value) {
    const store = verdictStores.get(currentStateKey())
    return Reflect.set(store as object, prop, value)
  },
})

/** 删除库时释放其结论缓存 */
export function disposeVerdictStore(libraryId: number): void {
  verdictStores.clear(libraryId)
}
