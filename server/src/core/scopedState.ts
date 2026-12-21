/**
 * 按库隔离的任务状态存储（2026-12-17 多库运行时改造）
 *
 * 为什么不用模块级单例：
 *   旧实现每个任务只有一份全局状态（scanProgress / syncState / ...），切库必须
 *   清空/复位，导致 A 库在跑任务时 B 库一操作就把 A 的状态冲掉。现在每个库各自
 *   维护一份状态，状态键取请求 ALS 上下文里的 libraryId；
 *
 * 为什么还导出 Proxy：
 *   业务代码与数百个既有单测都以 `scanProgress.status` 这种属性方式读写状态。
 *   Proxy 把属性访问转发到「当前请求作用域对应库」的真实对象，同一套机制既服务
 *   生产（请求/任务都带上下文），也兼容单测在无作用域时落入 0 号槽位。
 *   这不是兼容旧架构的补丁：生产路径所有读写都必须处于某个库作用域内。
 */
import { libraryPaths } from './libraryRuntime.js'

/** 当前作用域对应库的键；无作用域（单测/CLI 默认路径）归入 0 */
export function currentStateKey(): number {
  return libraryPaths().libraryId ?? 0
}

export interface ScopedStateStore<T> {
  /** 当前作用域的状态对象（不存在则懒创建） */
  readonly proxy: T
  /** 取指定库的状态对象（不存在则懒创建） */
  get(libraryId: number): T
  /** 只读查询，不存在返回 undefined（不触发创建） */
  peek(libraryId: number): T | undefined
  /** 只重置已存在的状态对象（不新建），便于按库清理 */
  clear(libraryId: number): void
  clearAll(): void
  entries(): IterableIterator<[number, T]>
  ids(): number[]
}

export function createScopedState<T>(factory: (libraryId: number) => T): ScopedStateStore<T> {
  const states = new Map<number, T>()

  const get = (libraryId: number): T => {
    let s = states.get(libraryId)
    if (!s) {
      s = factory(libraryId)
      states.set(libraryId, s)
    }
    return s
  }

  const proxy = new Proxy({} as object, {
    get(_target, prop) {
      const state = get(currentStateKey())
      return Reflect.get(state as object, prop)
    },
    set(_target, prop, value) {
      const state = get(currentStateKey())
      return Reflect.set(state as object, prop, value)
    },
    deleteProperty(_target, prop) {
      const state = get(currentStateKey())
      return Reflect.deleteProperty(state as object, prop)
    },
    has(_target, prop) {
      return Reflect.has(get(currentStateKey()) as object, prop)
    },
    ownKeys() {
      return Reflect.ownKeys(get(currentStateKey()) as object)
    },
    getOwnPropertyDescriptor(_target, prop) {
      return Reflect.getOwnPropertyDescriptor(get(currentStateKey()) as object, prop)
    },
  }) as T

  return {
    proxy,
    get,
    peek: (libraryId) => states.get(libraryId),
    clear: (libraryId) => {
      states.delete(libraryId)
    },
    clearAll: () => states.clear(),
    entries: () => states.entries(),
    ids: () => [...states.keys()],
  }
}
