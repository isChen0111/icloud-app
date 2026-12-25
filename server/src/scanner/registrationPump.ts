/**
 * 增量登记投递泵（事件驱动登记的节流/合批层）
 *
 * 职责边界：
 *   - 只负责把「刚写完稳定的文件路径」攒成小批、单飞投递；
 *   - 不认识 watcher、fsImport、scanner 的业务，只调用注入的 `dispatch(paths)`；
 *   - 时刻在飞（draining）时新来的路径自动并入下一批，不堆出成百上千个排队任务；
 *   - 空闲时用很短的 `coalesceMs` 合并同一瞬间落稳的文件（例如导入的实况主图+MOV）。
 *
 * 为什么不再用「文件数阈值 + 分钟级间隔」的退避触发器：
 *   资产登记已经能按路径增量处理，登记不再是重活；延迟几秒/几十秒只会让用户
 *   看到下载一直动、照片墙和缩略图队列却空着。这里唯一保留的是毫秒级的合批，
 *   用来省 DB 事务，不是用来拖延。
 */
export interface RegistrationPumpOptions {
  /** 空闲时合并短时间内的路径，默认 150ms（只为减少事务次数，不影响及时性） */
  coalesceMs?: number
  /** dispatch 抛错时回调（默认吞掉，由调用方注入日志；收尾全量扫描负责兜底） */
  onError?: (err: unknown) => void
}

export interface RegistrationPump {
  /** 追加路径（绝对或相对路径，原样交给 dispatch；重复路径在合批前去重） */
  push(paths: readonly string[]): void
  /** 停止定时器并等待所有已入队路径投递完成（收尾全量扫描前调用） */
  flush(): Promise<void>
  /** 丢弃未投递路径并停用（删库/任务销毁；不会中断仍在飞的 dispatch） */
  dispose(): void
}

export function createRegistrationPump(
  dispatch: (paths: string[]) => Promise<unknown>,
  options: RegistrationPumpOptions = {},
): RegistrationPump {
  const coalesceMs = Math.max(0, options.coalesceMs ?? 150)
  let pending: string[] = []
  let pendingSet = new Set<string>()
  let timer: NodeJS.Timeout | null = null
  let draining: Promise<void> | null = null
  let disposed = false

  const clearTimer = (): void => {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
  }

  const takeBatch = (): string[] => {
    const batch = pending
    pending = []
    pendingSet = new Set<string>()
    return batch
  }

  const drain = (): Promise<void> => {
    if (draining) return draining
    if (disposed || pending.length === 0) return Promise.resolve()
    draining = (async () => {
      while (!disposed && pending.length > 0) {
        const batch = takeBatch()
        try {
          await dispatch(batch)
        } catch (err) {
          options.onError?.(err)
        }
      }
    })().finally(() => {
      draining = null
    })
    return draining
  }

  const schedule = (): void => {
    if (disposed || timer || draining) return
    timer = setTimeout(() => {
      timer = null
      void drain()
    }, coalesceMs)
    timer.unref?.()
  }

  return {
    push(paths) {
      if (disposed || paths.length === 0) return
      let added = false
      for (const p of paths) {
        if (!p || pendingSet.has(p)) continue
        pendingSet.add(p)
        pending.push(p)
        added = true
      }
      if (added) schedule()
    },
    async flush() {
      clearTimer()
      while (!disposed && (draining || pending.length > 0)) {
        if (draining) await draining
        else await drain()
      }
    },
    dispose() {
      disposed = true
      clearTimer()
      pending = []
      pendingSet = new Set<string>()
    },
  }
}
