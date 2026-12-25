import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileNameFromLogPath, interpretSyncLine } from './progress.js'
import type { SyncProgressCounters } from './progress.js'

function counters(): SyncProgressCounters {
  return { skippedExisting: 0 }
}

test('interpretSyncLine：真实带时间戳日志推进阶段文案，不把日志前缀当行首', () => {
  const c = counters()
  assert.equal(
    interpretSyncLine('2026-12-25 12:30:40 DEBUG    Looking up all photos and videos...', c)?.message,
    '正在读取 iCloud 照片列表…',
  )
  assert.equal(
    interpretSyncLine('2026-12-25 12:30:40 INFO     Processing user: user@example.com', c)?.message,
    '正在连接 iCloud…',
  )
})

test('interpretSyncLine：汇总行只提示核对本地文件，不误判成开始下载某个文件', () => {
  const c = counters()
  const update = interpretSyncLine(
    '2026-12-25 12:41:36 INFO     Downloading the first 20 original photos and videos to F:\\lib\\icloud ...',
    c,
  )
  assert.equal(update?.message, '正在核对本地已有文件…')
  assert.equal(update?.completed, undefined)
})

test('interpretSyncLine：already exists 累计已跳过数量并持续更新提示', () => {
  const c = counters()
  const line = '2026-12-25 12:32:18 DEBUG    F:\\lib\\icloud\\2025\\02\\26\\IMG_1168.MOV already exists'
  assert.equal(interpretSyncLine(line, c)?.message, '正在核对本地已有文件（已跳过 1 项）…')
  interpretSyncLine(line, c)
  assert.equal(interpretSyncLine(line, c)?.message, '正在核对本地已有文件（已跳过 3 项）…')
  assert.equal(c.skippedExisting, 3)
})

test('interpretSyncLine：路径中间被截断成 ... 时仍能从末尾取出文件名', () => {
  const c = counters()
  const update = interpretSyncLine(
    '2026-12-25 12:32:18 DEBUG    Downloading F:\\Agent Program\\icloud-app\\d...toLib\\lib1\\icloud\\2025\\02\\24\\IMG_1025.MOV...',
    c,
  )
  assert.equal(update?.message, '正在下载 IMG_1025.MOV…')
  assert.equal(update?.completed, undefined)
})

test('interpretSyncLine：续传行使用完整路径取文件名', () => {
  const c = counters()
  const update = interpretSyncLine(
    '2026-12-25 12:32:18 DEBUG    Resuming downloading of F:\\lib\\icloud\\2025\\02\\24\\IMG_1025.MOV from 23592960',
    c,
  )
  assert.equal(update?.message, '正在继续下载 IMG_1025.MOV…')
  assert.equal(update?.completed, undefined)
})

test('interpretSyncLine：Downloaded 行才计入完成，与 Downloading 开始行区分', () => {
  const c = counters()
  const done = interpretSyncLine(
    '2026-12-25 12:36:00 INFO     Downloaded F:\\lib\\icloud\\2025\\02\\24\\IMG_1025.MOV',
    c,
  )
  assert.equal(done?.completed, true)
  assert.equal(done?.message, undefined)

  const start = interpretSyncLine(
    '2026-12-25 12:36:00 DEBUG    Downloading F:\\lib\\icloud\\2025\\02\\24\\IMG_1026.MOV...',
    c,
  )
  assert.equal(start?.completed, undefined)
  assert.equal(start?.message, '正在下载 IMG_1026.MOV…')
})

test('interpretSyncLine：未识别的调试行返回 null，不改动计数与文案', () => {
  const c = counters()
  assert.equal(
    interpretSyncLine('2026-12-25 12:41:38 DEBUG    Response for F:\\lib\\a.HEIC: status 200', c),
    null,
  )
  assert.equal(interpretSyncLine('', c), null)
  assert.equal(c.skippedExisting, 0)
})

test('fileNameFromLogPath：兼容正反斜杠、引号与尾部省略号', () => {
  assert.equal(fileNameFromLogPath('"F:\\a\\b\\IMG_0001.HEIC..."'), 'IMG_0001.HEIC')
  assert.equal(fileNameFromLogPath('F:/a/b/IMG_0002.MOV…'), 'IMG_0002.MOV')
  assert.equal(fileNameFromLogPath('F:\\a\\...'), '')
})
