import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import Database from 'better-sqlite3'
import {
  bumpDataVersion,
  getDataVersion,
  invalidateDataVersionCache,
  readDataVersionByPath,
  resetDataVersionCacheForTest,
} from './dataVersion.js'

test('dataVersion：无此键视为 0；bump 原子递增并持久化，重开连接仍保持', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'data-version-'))
  const dbPath = path.join(dir, 'library.db')
  try {
    resetDataVersionCacheForTest()
    const db = new Database(dbPath)
    db.exec(`CREATE TABLE app_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`)
    assert.equal(getDataVersion(db), 0)
    assert.equal(bumpDataVersion(db), 1)
    assert.equal(bumpDataVersion(db), 2)
    assert.equal(getDataVersion(db), 2)
    db.close()

    resetDataVersionCacheForTest()
    const reopened = new Database(dbPath)
    assert.equal(getDataVersion(reopened), 2, '版本跨重启持久化')
    reopened.close()
    assert.equal(readDataVersionByPath(dbPath), 2)
  } finally {
    resetDataVersionCacheForTest()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('dataVersion：readDataVersionByPath 对不存在的库返回 0，坏库不抛错', () => {
  resetDataVersionCacheForTest()
  assert.equal(readDataVersionByPath(path.join(os.tmpdir(), 'no-such-lib-xyz.db')), 0)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'data-version-bad-'))
  try {
    const badPath = path.join(dir, 'library.db')
    fs.writeFileSync(badPath, 'not a sqlite file')
    assert.equal(readDataVersionByPath(badPath), 0)
  } finally {
    resetDataVersionCacheForTest()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('dataVersion：删除重建库时 invalidate 后读到新库版本，不沿用旧缓存', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'data-version-recreate-'))
  const dbPath = path.join(dir, 'library.db')
  try {
    resetDataVersionCacheForTest()
    const db = new Database(dbPath)
    db.exec(`CREATE TABLE app_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`)
    bumpDataVersion(db)
    bumpDataVersion(db)
    db.close()
    assert.equal(readDataVersionByPath(dbPath), 2)

    // 模拟删库后同路径重建：新库无此键
    fs.rmSync(dir, { recursive: true, force: true })
    fs.mkdirSync(dir, { recursive: true })
    invalidateDataVersionCache(dbPath)
    assert.equal(readDataVersionByPath(dbPath), 0)
  } finally {
    resetDataVersionCacheForTest()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
