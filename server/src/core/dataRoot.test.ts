/**
 * 数据根解析测试（2026-12-16 引入，2026-12-21 默认布局统一为 <项目根>/data）
 *
 * 钉住「配置了就用配置、没配置/坏文件就回落 <项目根>/data」。
 * 只测纯函数，不碰真实的 data-dir.txt 与任何数据目录。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DATA_DIR_FILE, resolveDataRoot } from './dataRoot.js'

function tmpProject(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dataroot-test-'))
}

test('dataRoot: 没有 data-dir.txt → 默认数据根为 <项目根>/data/{cache,PhotoLib,logs}', () => {
  const dir = tmpProject()
  try {
    const r = resolveDataRoot(dir)
    assert.equal(r.configured, false)
    assert.equal(r.dir, path.join(dir, 'data'))
    assert.equal(r.cacheDir, path.join(dir, 'data', 'cache'))
    assert.equal(r.photoLibDir, path.join(dir, 'data', 'PhotoLib'))
    assert.equal(r.logsDir, path.join(dir, 'data', 'logs'))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('dataRoot: 绝对路径 → cache、PhotoLib、logs 整体落到数据根下', () => {
  const dir = tmpProject()
  const data = path.join(dir, 'my-data')
  try {
    fs.writeFileSync(path.join(dir, DATA_DIR_FILE), data + '\n', 'utf8')
    const r = resolveDataRoot(dir)
    assert.equal(r.configured, true)
    assert.equal(r.dir, data)
    assert.equal(r.cacheDir, path.join(data, 'cache'))
    assert.equal(r.photoLibDir, path.join(data, 'PhotoLib'))
    assert.equal(r.logsDir, path.join(data, 'logs'))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('dataRoot: 相对路径按项目目录解析；BOM、注释、空行都能容忍', () => {
  const dir = tmpProject()
  try {
    fs.writeFileSync(
      path.join(dir, DATA_DIR_FILE),
      '\uFEFF# 数据目录\r\n\r\n  ./my-data  \r\nignored-second-line\r\n',
      'utf8',
    )
    const r = resolveDataRoot(dir)
    assert.equal(r.configured, true)
    assert.equal(r.dir, path.resolve(dir, 'my-data'))
    assert.equal(r.cacheDir, path.resolve(dir, 'my-data', 'cache'))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('dataRoot: 空文件 / 只有注释 → 回落默认 <项目根>/data', () => {
  const dir = tmpProject()
  try {
    fs.writeFileSync(path.join(dir, DATA_DIR_FILE), '# 还没选\n\n', 'utf8')
    const r = resolveDataRoot(dir)
    assert.equal(r.configured, false)
    assert.equal(r.dir, path.join(dir, 'data'))
    assert.equal(r.cacheDir, path.join(dir, 'data', 'cache'))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
