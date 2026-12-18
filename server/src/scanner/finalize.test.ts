/**
 * 扫描第 ⑦ 段：缩略图队列收尾（finishThumbnails）
 *
 * 回归点：pending 查询只做一次；已有可用缓存的文件补记为 done 且不入队，
 * 真正缺缓存的条目才进入待生成列表。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import Database from 'better-sqlite3'
import { finishThumbnails } from './finalize.js'

test('finishThumbnails：一次查询完成缓存对账，已有缓存的 pending 补记 done', () => {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE assets (
      id INTEGER PRIMARY KEY,
      file_path TEXT,
      type TEXT,
      thumb_status TEXT,
      thumb_error TEXT
    )
  `)
  const insert = db.prepare(
    `INSERT INTO assets (id, file_path, type, thumb_status, thumb_error) VALUES (?, ?, ?, 'pending', NULL)`,
  )
  insert.run(1, 'icloud/2026/01/01/IMG_1.HEIC', 'photo')
  insert.run(2, 'icloud/2026/01/01/IMG_2.HEIC', 'photo')
  db.prepare(`INSERT INTO assets (id, file_path, type, thumb_status) VALUES (3, 'x', 'photo', 'done')`).run()

  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'finalize-thumb-'))
  try {
    const gridDir = path.join(cacheDir, 'thumbs', 'grid')
    fs.mkdirSync(gridDir, { recursive: true })
    fs.writeFileSync(path.join(gridDir, '1.webp'), 'cached')

    finishThumbnails(db, cacheDir, false)

    const rows = db.prepare(`SELECT id, thumb_status, thumb_error FROM assets ORDER BY id`).all() as {
      id: number
      thumb_status: string
      thumb_error: string | null
    }[]
    assert.deepEqual(
      rows.map((r) => [r.id, r.thumb_status, r.thumb_error]),
      [
        [1, 'done', null],
        [2, 'pending', null],
        [3, 'done', null],
      ],
    )
  } finally {
    db.close()
    fs.rmSync(cacheDir, { recursive: true, force: true })
  }
})
