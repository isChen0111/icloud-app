import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { scanDownloadParts } from './downloadActivity.js'

function makeTempRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'download-activity-test-'))
}

test('scanDownloadParts：递归汇总 .part 数量、总大小与最新写入时间', () => {
  const root = makeTempRoot()
  try {
    const dirA = path.join(root, '2025', '02', '24')
    const dirB = path.join(root, '2025', '02', '25')
    fs.mkdirSync(dirA, { recursive: true })
    fs.mkdirSync(dirB, { recursive: true })
    const p1 = path.join(dirA, 'AFZAOELN6OZILRN3BN3CUMFQJH6QJE32OE======.part')
    const p2 = path.join(dirB, 'OTHERVALUE======.part')
    fs.writeFileSync(p1, Buffer.alloc(100, 1))
    fs.writeFileSync(p2, Buffer.alloc(250, 2))
    const older = new Date('2026-12-25T04:00:00.000Z')
    const newer = new Date('2026-12-25T04:02:00.000Z')
    fs.utimesSync(p1, older, older)
    fs.utimesSync(p2, newer, newer)

    const snap = scanDownloadParts(root)
    assert.equal(snap.count, 2)
    assert.equal(snap.totalSize, 350)
    assert.equal(snap.newestMtimeMs, newer.getTime())
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('scanDownloadParts：忽略普通文件与目录，只统计 .part 临时文件', () => {
  const root = makeTempRoot()
  try {
    fs.mkdirSync(path.join(root, '2025', '02', '24'), { recursive: true })
    fs.writeFileSync(path.join(root, '2025', '02', '24', 'IMG_1025.MOV'), Buffer.alloc(500, 1))
    fs.writeFileSync(path.join(root, '2025', '02', '24', '.DS_Store'), Buffer.alloc(10, 1))

    const snap = scanDownloadParts(root)
    assert.deepEqual(snap, { count: 0, totalSize: 0, newestMtimeMs: null })
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('scanDownloadParts：目录不存在时降级为空快照，不抛错', () => {
  const missing = path.join(os.tmpdir(), 'download-activity-missing-dir-xyz')
  assert.deepEqual(scanDownloadParts(missing), { count: 0, totalSize: 0, newestMtimeMs: null })
})

test('scanDownloadParts：.part 继续追加写入后最新时间会前进', () => {
  const root = makeTempRoot()
  try {
    const file = path.join(root, 'abc.part')
    fs.writeFileSync(file, Buffer.alloc(10, 1))
    const first = scanDownloadParts(root)
    const older = new Date('2026-12-25T04:00:00.000Z')
    fs.utimesSync(file, older, older)
    const afterOld = scanDownloadParts(root)
    assert.equal(afterOld.newestMtimeMs, older.getTime())

    fs.appendFileSync(file, Buffer.alloc(20, 2))
    const afterGrow = scanDownloadParts(root)
    assert.equal(afterGrow.totalSize, 30)
    assert.ok((afterGrow.newestMtimeMs ?? 0) > afterOld.newestMtimeMs!)
    assert.equal(first.totalSize, 10)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
