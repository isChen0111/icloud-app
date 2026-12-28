/**
 * 删除接口超时策略：
 * - 含云端删除时后端要跑 icloudpd（上限 10 分钟），前端不能沿用全局 20 秒超时；
 * - 只删本机仍然保持 20 秒兜底。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DELETE_CLOUD_TIMEOUT_MS, deleteAssets, RequestTimeoutError } from './client'

function stubPendingFetch(): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
        }),
    ),
  )
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('deleteAssets 超时', () => {
  it('含云端删除：20 秒不误报超时，11 分钟才报 RequestTimeoutError', async () => {
    vi.useFakeTimers()
    stubPendingFetch()
    let error: unknown = null
    const pending = deleteAssets([1, 2], true).catch((err) => {
      error = err
    })

    await vi.advanceTimersByTimeAsync(20_000)
    expect(error).toBeNull()

    await vi.advanceTimersByTimeAsync(DELETE_CLOUD_TIMEOUT_MS - 20_000)
    await pending
    expect(error).toBeInstanceOf(RequestTimeoutError)
    expect((error as Error).message).toBe('请求超时，请稍后重试')
  })

  it('只删本机：仍在 20 秒超时', async () => {
    vi.useFakeTimers()
    stubPendingFetch()
    let error: unknown = null
    const pending = deleteAssets([1], false).catch((err) => {
      error = err
    })

    await vi.advanceTimersByTimeAsync(19_999)
    expect(error).toBeNull()

    await vi.advanceTimersByTimeAsync(1)
    await pending
    expect(error).toBeInstanceOf(RequestTimeoutError)
  })
})
