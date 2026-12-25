import { test } from 'node:test'
import assert from 'node:assert/strict'
import { classifySyncFailure, evaluateStallProgress, isAuthFailureLine } from './syncFailure.js'

test('classifySyncFailure：识别会话/认证失效', () => {
  const cases = [
    'ERROR: Authentication required. Please log in again.',
    'Session expired, please login again',
    'HTTP Error 401: Unauthorized',
    'status code 403',
    'ERROR: invalid session token',
  ]
  for (const line of cases) {
    assert.equal(classifySyncFailure([line]), 'auth', `应识别为 auth：${line}`)
    assert.equal(isAuthFailureLine(line), true, `实时行匹配应命中：${line}`)
  }
})

test('classifySyncFailure：识别瞬时网络错误', () => {
  const cases = [
    'ConnectionResetError: [Errno 104] Connection reset by peer',
    'requests.exceptions.ReadTimeout: HTTPSConnectionPool timed out',
    'ssl.SSLError: EOF occurred in violation of protocol',
    'HTTP Error 502: Bad Gateway',
    'Max retries exceeded with url /setup/endpoint',
    'getaddrinfo ENOTFOUND pXX-icloud.com',
    "Connection aborted.', RemoteDisconnected('Remote end closed connection without response')",
  ]
  for (const line of cases) {
    assert.equal(classifySyncFailure([line]), 'network', `应识别为 network：${line}`)
  }
})

test('classifySyncFailure：普通输出归为 unknown', () => {
  assert.equal(classifySyncFailure([]), 'unknown')
  assert.equal(classifySyncFailure(['Downloading C:\\Photos\\IMG_0001.HEIC']), 'unknown')
})

test('classifySyncFailure：认证失效优先于网络异常', () => {
  const lines = ['Connection reset by peer', 'HTTP Error 401 Unauthorized']
  assert.equal(classifySyncFailure(lines), 'auth')
})

test('classifySyncFailure：只看最近 30 行，旧尝试的网络错误不污染当前判定', () => {
  const oldFailures = Array.from({ length: 40 }, () => 'Connection reset by peer')
  const recentLines = Array.from({ length: 30 }, () => 'ordinary output')
  assert.equal(classifySyncFailure([...oldFailures, ...recentLines]), 'unknown')
})

test('evaluateStallProgress：无进展达到阈值才判定僵死', () => {
  const base = {
    lastActivityAt: 0,
    timeoutMs: 120_000,
    downloadActivityAt: null,
  }
  assert.equal(evaluateStallProgress({ ...base, now: 119_999 }).stalled, false)
  assert.equal(evaluateStallProgress({ ...base, now: 120_000 }).stalled, true)
})

test('evaluateStallProgress：下载目录 .part 最近有写入时刷新活动时间', () => {
  const result = evaluateStallProgress({
    now: 120_000,
    lastActivityAt: 0,
    timeoutMs: 120_000,
    downloadActivityAt: 110_000,
  })
  assert.equal(result.stalled, false)
  assert.equal(result.activityAt, 110_000)
})

test('evaluateStallProgress：临时文件写入时间过旧仍按原活动时间判定', () => {
  const result = evaluateStallProgress({
    now: 130_000,
    lastActivityAt: 0,
    timeoutMs: 120_000,
    downloadActivityAt: 9_000,
  })
  assert.equal(result.stalled, true)
  assert.equal(result.activityAt, 9_000)
})

test('evaluateStallProgress：异常的未来文件时间被忽略，不会让看门狗永不触发', () => {
  const first = evaluateStallProgress({
    now: 10_000,
    lastActivityAt: 0,
    timeoutMs: 120_000,
    downloadActivityAt: 999_999_999,
  })
  assert.equal(first.activityAt, 0)
  assert.equal(first.stalled, false)

  const later = evaluateStallProgress({
    now: 130_000,
    lastActivityAt: first.activityAt,
    timeoutMs: 120_000,
    downloadActivityAt: 999_999_999,
  })
  assert.equal(later.stalled, true)
})

test('evaluateStallProgress：timeout=0 关闭看门狗', () => {
  assert.equal(
    evaluateStallProgress({
      now: 10_000_000,
      lastActivityAt: 0,
      timeoutMs: 0,
      downloadActivityAt: null,
    }).stalled,
    false,
  )
})
