/**
 * meta.db 每日备份测试（阶段 3.5-A）
 *
 * 三件事必须成立，否则这个备份等于没有：
 *   ① 备份里能看到「刚写进去但还在 WAL 里」的行 —— 直接拷 .db 会漏掉它们
 *   ② 同一天只备一次（首启多次调用不会把 7 份配额刷完）
 *   ③ 超过保留份数时删最旧的，且只删自己命名的文件（别把 _bak 里别的东西带走）
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { backupMetaDbOncePerDay, pruneOldBackups } from './metaBackup.js'

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'metabak-'))
}

test('备份：WAL 里尚未 checkpoint 的行也在备份里，且产出一个可直接打开的单文件库', () => {
  const dir = tempDir()
  const metaPath = path.join(dir, 'meta.db')
  const src = new Database(metaPath)
  src.pragma('journal_mode = WAL')
  src.exec(`CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)`)
  src.prepare(`INSERT INTO t (v) VALUES ('新写的一行')`).run()
  // 此刻数据还在 -wal 里（未 checkpoint）：直接拷 .db 是看不到这一行的
  const backupDir = path.join(dir, '_bak', 'meta')
  const result = backupMetaDbOncePerDay(metaPath, backupDir, new Date(2026, 11, 13, 9, 0, 0))
  src.close()

  assert.ok(result.created, '应生成备份文件')
  assert.ok(fs.existsSync(result.created!))
  const bak = new Database(result.created!, { readonly: true })
  try {
    const row = bak.prepare(`SELECT v FROM t`).get() as { v: string }
    assert.equal(row.v, '新写的一行', 'WAL 里的行必须进备份')
  } finally {
    bak.close()
  }
  assert.deepEqual(
    fs.readdirSync(backupDir),
    ['meta-2026-12-13.db'],
    '按本地日期命名，且只有这一个文件',
  )
})

test('同一天只备一次：第二次调用不新建文件', () => {
  const dir = tempDir()
  const metaPath = path.join(dir, 'meta.db')
  new Database(metaPath).exec(`CREATE TABLE t (id INTEGER PRIMARY KEY)`)
  const backupDir = path.join(dir, '_bak', 'meta')
  const day = new Date(2026, 11, 13, 9, 0, 0)

  const first = backupMetaDbOncePerDay(metaPath, backupDir, day)
  const second = backupMetaDbOncePerDay(metaPath, backupDir, day)
  assert.ok(first.created)
  assert.equal(second.created, null)
  assert.equal(fs.readdirSync(backupDir).length, 1)
})

test('保留份数：超过 7 份删最旧，非本模块命名的文件不动', () => {
  const backupDir = tempDir()
  for (let day = 1; day <= 9; day++) {
    fs.writeFileSync(path.join(backupDir, `meta-2026-12-0${day}.db`), 'x')
  }
  fs.writeFileSync(path.join(backupDir, 'library.db'), '别动我')
  fs.writeFileSync(path.join(backupDir, 'meta-notes.txt'), '也别动我')

  const pruned = pruneOldBackups(backupDir, 7)
  assert.equal(pruned, 2)
  const left = fs.readdirSync(backupDir).sort()
  assert.ok(!left.includes('meta-2026-12-01.db'))
  assert.ok(!left.includes('meta-2026-12-02.db'))
  assert.ok(left.includes('meta-2026-12-09.db'))
  assert.ok(left.includes('library.db'))
  assert.ok(left.includes('meta-notes.txt'))
})

test('库还不存在：不报错、不建目录（全新安装的首启路径）', () => {
  const dir = tempDir()
  const result = backupMetaDbOncePerDay(path.join(dir, 'nope.db'), path.join(dir, '_bak', 'meta'))
  assert.equal(result.created, null)
  assert.equal(fs.existsSync(path.join(dir, '_bak')), false)
})
