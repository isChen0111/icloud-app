/**
 * 共享文件操作测试：原子复制与跨盘安全移动
 *
 * 重点守两条契约：
 *   - 复制/移动都保留 mtime（无 EXIF 文件的日期兜底依赖它）
 *   - 正式路径必须原子出现，失败或中途不留截断文件与 `.part`
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { copyAtomically, moveFileCrossSafe } from './fsOps.js'

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

test('copyAtomically 保留源 mtime，且正式路径上不留 .part', async () => {
  const dir = tempDir('fsops-copy-')
  try {
    const src = path.join(dir, 'a.jpg')
    const dst = path.join(dir, 'out', 'a.jpg')
    fs.mkdirSync(path.join(dir, 'out'), { recursive: true })
    fs.writeFileSync(src, 'photo-bytes')
    // 固定一个足够旧的 mtime：不保留时间戳的拷贝会变成「现在」
    const old = new Date(2019, 4, 6, 7, 8, 9)
    fs.utimesSync(src, old, old)

    await copyAtomically(src, dst)

    assert.ok(fs.existsSync(dst), '目标文件应存在')
    assert.equal(
      Math.trunc(fs.statSync(dst).mtimeMs),
      Math.trunc(fs.statSync(src).mtimeMs),
      '必须保留源 mtime（否则无 EXIF 文件日期退化成今天）',
    )
    const leftovers = fs.readdirSync(path.join(dir, 'out')).filter((n) => n.endsWith('.part'))
    assert.deepEqual(leftovers, [], '成功后不应留下 .part')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('copyAtomically 失败时不留正式文件与 .part', async () => {
  const dir = tempDir('fsops-copy-fail-')
  try {
    const dst = path.join(dir, 'out', 'missing.jpg')
    fs.mkdirSync(path.join(dir, 'out'), { recursive: true })

    await assert.rejects(copyAtomically(path.join(dir, 'does-not-exist.jpg'), dst), '源文件不存在时应抛错')
    assert.equal(fs.existsSync(dst), false, '正式路径上不得留下半成品')
    assert.deepEqual(fs.readdirSync(path.join(dir, 'out')), [], '临时文件也要清掉')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('copyAtomically 复制途中正式文件名不存在（先写 .part，最后才 rename）', async () => {
  const dir = tempDir('fsops-copy-progress-')
  try {
    const src = path.join(dir, 'big.bin')
    const outDir = path.join(dir, 'out')
    const dst = path.join(outDir, 'big.bin')
    fs.mkdirSync(outDir, { recursive: true })
    // 足够大的文件，才能在这一毫秒级的窗口里观察到「正在写」
    fs.writeFileSync(src, Buffer.alloc(24 * 1024 * 1024))

    const running = copyAtomically(src, dst)
    // 轮询到「.part 正在写」这一刻再断言（fs.cp 是异步的，调用返回时文件可能还没建）
    let sawPart = false
    for (let i = 0; i < 600; i++) {
      const names = fs.readdirSync(outDir)
      if (names.includes('big.bin')) break
      if (names.some((n) => n.endsWith('.part'))) {
        sawPart = true
        assert.equal(fs.existsSync(dst), false, '复制途中正式名上不得出现文件')
        break
      }
      await new Promise((resolve) => setTimeout(resolve, 1))
    }
    assert.ok(sawPart, '应能观察到 .part 写入阶段（否则说明没走原子写）')

    await running
    assert.ok(fs.existsSync(dst), '完成后才出现正式名')
    assert.equal(
      fs.readdirSync(outDir).filter((n) => n.endsWith('.part')).length,
      0,
      '完成后 .part 应被 rename 走',
    )
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('moveFileCrossSafe 同盘移动保留 mtime 并移除源文件', async () => {
  const dir = tempDir('fsops-move-')
  try {
    const src = path.join(dir, 'src.jpg')
    const dst = path.join(dir, 'out', 'dst.jpg')
    fs.mkdirSync(path.dirname(dst), { recursive: true })
    fs.writeFileSync(src, 'photo-bytes')
    const old = new Date(2020, 1, 2, 3, 4, 5)
    fs.utimesSync(src, old, old)

    await moveFileCrossSafe(src, dst)

    assert.ok(fs.existsSync(dst), '目标文件应存在')
    assert.equal(fs.existsSync(src), false, '移动完成后源文件应被移除')
    assert.equal(Math.trunc(fs.statSync(dst).mtimeMs), Math.trunc(old.getTime()), '移动后 mtime 应保持不变')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
