/**
 * 扫描第 ① 段（collect）进度上报的回归测试。
 *
 * 背景：库目录遍历 + 全量 stat 在万级文件上要十几秒。旧实现直到全部 stat 完才把
 * `totalFiles` 写出去并让 `scannedFiles` 保持 0，前端整个收集阶段只能显示
 * 「已检查 0 个文件」，看起来像卡死。这里钉住三件事：
 *   ① 遍历阶段先明确上报「正在遍历目录…」；
 *   ② 遍历结束（拿到媒体候选总数）后立刻把 totalFiles 切到真实总数，而不是等 stat 全部完成；
 *   ③ stat 期间每 200 个文件更新一次 scannedFiles，最终收尾到 total/total。
 */
import { testInLibrary as test } from '../test-utils/libraryScope.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { LibraryPaths } from '../core/libraryRuntime.js'
import { collectMediaFiles } from './collect.js'
import { scanProgress } from './state.js'

test('collectMediaFiles：遍历阶段给出遍历文案，遍历结束立刻发布总数，stat 过程中持续更新 scannedFiles', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'icloud-collect-progress-'))
  const root = path.join(dir, 'photos')
  const dateDir = path.join(root, 'icloud', '2026', '12', '16')
  fs.mkdirSync(dateDir, { recursive: true })
  // 用 605 个文件确保 stat 会跨多个事件循环批次，能观察到「总数已发布、但尚未检查完」的中间态
  const total = 605
  for (let i = 0; i < total; i++) {
    fs.writeFileSync(path.join(dateDir, `IMG_${i}.jpg`), '')
  }

  scanProgress.status = 'scanning'
  scanProgress.totalFiles = 0
  scanProgress.scannedFiles = 0
  scanProgress.message = ''

  try {
    const lib = { root } as LibraryPaths
    const promise = collectMediaFiles(lib, 0)
    // collect 在第一个 await 之前就会写入遍历态，这里可以直接断言
    assert.equal(scanProgress.totalFiles, 0)
    assert.equal(scanProgress.message, '正在遍历目录…')

    const done = promise.then(() => 'done')
    const snapshots: Array<{ total: number; scanned: number; message: string }> = []

    // 每轮事件循环记录一次进度，验证中间态确实被暴露出去
    for (;;) {
      const tick = new Promise<'tick'>((resolve) => setImmediate(() => resolve('tick')))
      const winner = await Promise.race([done, tick])
      if (winner === 'done') break
      snapshots.push({
        total: scanProgress.totalFiles,
        scanned: scanProgress.scannedFiles,
        message: scanProgress.message,
      })
    }

    const result = await promise
    assert.equal(result.files.length, total)
    assert.equal(scanProgress.totalFiles, total)
    assert.equal(scanProgress.scannedFiles, total)
    assert.ok(
      snapshots.some((s) => s.total === total && s.scanned > 0 && s.scanned < total),
      `应观察到「总数已发布、scanned 尚未到 total」的中间进度，实际快照：${JSON.stringify(snapshots.slice(0, 20))}`,
    )
  } finally {
    scanProgress.status = 'idle'
    scanProgress.totalFiles = 0
    scanProgress.scannedFiles = 0
    scanProgress.message = ''
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
