/**
 * 数据根迁移测试（2026-12-21）
 *
 * 用临时项目目录造一份旧布局（PhotoLib + server/cache/meta.db），验证：
 *   ① plan 只算映射，不改文件；
 *   ② execute 移动两棵目录树、改写 meta.db 绝对路径、保留外部路径；
 *   ③ 迁移前 meta.db 备份存在且里面仍是旧路径；
 *   ④ 配置了 data-dir.txt / 目标非空 / 缺旧注册表时拒绝迁移。
 * 不读写真实照片库与真实 server/cache。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { executeDefaultDataRootMigration, planDefaultDataRootMigration } from './dataRootMigration.js'

interface Fixture {
  dir: string
  oldPhoto: string
  oldCache: string
  oldMeta: string
  externalPhotos: string
  externalCache: string
  externalCookies: string
}

function makeLegacyProject(): Fixture {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dataroot-migrate-'))
  const oldPhoto = path.join(dir, 'PhotoLib')
  const oldCache = path.join(dir, 'server', 'cache')
  const oldMeta = path.join(oldCache, 'meta.db')
  const externalPhotos = path.join(dir, 'external', 'photos')
  const externalCache = path.join(dir, 'external', 'cache')
  const externalCookies = path.join(externalCache, 'cookies')

  fs.mkdirSync(path.join(oldPhoto, 'lib1', 'icloud', '2026'), { recursive: true })
  fs.writeFileSync(path.join(oldPhoto, 'lib1', 'icloud', '2026', 'a.jpg'), 'photo-a')
  fs.mkdirSync(path.join(oldPhoto, 'lib2', 'import'), { recursive: true })
  fs.writeFileSync(path.join(oldPhoto, 'lib2', 'import', 'b.jpg'), 'photo-b')

  fs.mkdirSync(path.join(oldCache, 'lib1', 'thumbs', 'grid'), { recursive: true })
  fs.mkdirSync(path.join(oldCache, 'lib1', 'cookies'), { recursive: true })
  fs.mkdirSync(path.join(oldCache, 'lib2', 'cookies'), { recursive: true })
  fs.writeFileSync(path.join(oldCache, 'lib1', 'library.db'), 'db1')
  fs.writeFileSync(path.join(oldCache, 'lib1', 'thumbs', 'grid', '1.webp'), 'thumb1')
  fs.writeFileSync(path.join(oldCache, 'lib1', 'cookies', 'c.txt'), 'cookie1')
  fs.writeFileSync(path.join(oldCache, 'lib2', 'cookies', 'c.txt'), 'cookie2')

  fs.mkdirSync(externalPhotos, { recursive: true })
  fs.mkdirSync(externalCookies, { recursive: true })
  fs.writeFileSync(path.join(externalPhotos, 'x.jpg'), 'external')
  fs.writeFileSync(path.join(externalCookies, 'c.txt'), 'external-cookie')

  const db = new Database(oldMeta)
  db.exec(`
    CREATE TABLE libraries (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      library_root TEXT NOT NULL,
      cache_dir TEXT NOT NULL,
      cookie_dir TEXT NOT NULL
    )
  `)
  const insert = db.prepare(
    'INSERT INTO libraries (id, name, library_root, cache_dir, cookie_dir) VALUES (?, ?, ?, ?, ?)',
  )
  insert.run(
    1,
    '我的相册',
    path.join(oldPhoto, 'lib1'),
    path.join(oldCache, 'lib1'),
    path.join(oldCache, 'lib1', 'cookies'),
  )
  insert.run(
    2,
    '第二库',
    path.join(oldPhoto, 'lib2'),
    path.join(oldCache, 'lib2'),
    path.join(oldCache, 'lib2', 'cookies'),
  )
  insert.run(3, '外部路径库', externalPhotos, externalCache, externalCookies)
  db.close()

  return { dir, oldPhoto, oldCache, oldMeta, externalPhotos, externalCache, externalCookies }
}

test('plan：只计算映射，不移动目录也不改 meta.db', () => {
  const fx = makeLegacyProject()
  try {
    const plan = planDefaultDataRootMigration(fx.dir)
    assert.equal(plan.newDataRoot, path.join(fx.dir, 'data'))
    assert.equal(plan.newPhotoLibDir, path.join(fx.dir, 'data', 'PhotoLib'))
    assert.equal(plan.newCacheDir, path.join(fx.dir, 'data', 'cache'))
    assert.equal(plan.rows.length, 3)
    assert.equal(plan.untouchedPathCount, 3, '外部路径库的三列都应保留原样')

    const first = plan.rows[0]!
    assert.equal(first.libraryRoot.newPath, path.join(fx.dir, 'data', 'PhotoLib', 'lib1'))
    assert.equal(first.cacheDir.newPath, path.join(fx.dir, 'data', 'cache', 'lib1'))
    assert.equal(first.cookieDir.newPath, path.join(fx.dir, 'data', 'cache', 'lib1', 'cookies'))
    assert.equal(first.libraryRoot.existed, true)

    const external = plan.rows[2]!
    assert.equal(external.libraryRoot.newPath, null)
    assert.equal(external.cacheDir.newPath, null)
    assert.equal(external.cookieDir.newPath, null)

    assert.ok(fs.existsSync(fx.oldMeta), 'dry-run 不应移动旧目录')
    assert.ok(!fs.existsSync(plan.newDataRoot), 'dry-run 不应创建新数据根')
  } finally {
    fs.rmSync(fx.dir, { recursive: true, force: true })
  }
})

test('execute：移动目录、改写 meta.db 路径、保留备份与外部路径', () => {
  const fx = makeLegacyProject()
  try {
    const result = executeDefaultDataRootMigration(fx.dir, new Date(2026, 11, 21, 12, 0, 0))
    const newRoot = path.join(fx.dir, 'data')
    const newPhoto = path.join(newRoot, 'PhotoLib')
    const newCache = path.join(newRoot, 'cache')

    assert.equal(result.movedPhotoLib, true)
    assert.equal(result.movedCache, true)
    assert.ok(!fs.existsSync(fx.oldPhoto), '旧 PhotoLib 应已移走')
    assert.ok(!fs.existsSync(fx.oldCache), '旧 server/cache 应已移走')
    assert.equal(fs.readFileSync(path.join(newPhoto, 'lib1', 'icloud', '2026', 'a.jpg'), 'utf8'), 'photo-a')
    assert.equal(fs.readFileSync(path.join(newCache, 'lib1', 'cookies', 'c.txt'), 'utf8'), 'cookie1')
    assert.equal(fs.readFileSync(path.join(fx.externalPhotos, 'x.jpg'), 'utf8'), 'external', '外部路径不动')

    const db = new Database(path.join(newCache, 'meta.db'), { readonly: true })
    try {
      const rows = db
        .prepare('SELECT id, library_root, cache_dir, cookie_dir FROM libraries ORDER BY id')
        .all() as Array<{ id: number; library_root: string; cache_dir: string; cookie_dir: string }>
      assert.equal(rows[0]!.library_root, path.join(newPhoto, 'lib1'))
      assert.equal(rows[0]!.cache_dir, path.join(newCache, 'lib1'))
      assert.equal(rows[0]!.cookie_dir, path.join(newCache, 'lib1', 'cookies'))
      assert.equal(rows[2]!.library_root, fx.externalPhotos, '外部路径原样保留')
      assert.equal(rows[2]!.cache_dir, fx.externalCache)
      assert.equal(rows[2]!.cookie_dir, fx.externalCookies)
    } finally {
      db.close()
    }

    const expectedBackup = path.join(newCache, '_bak', 'data-root-migration-20261221-120000', 'meta.db')
    assert.equal(result.backupMetaPath, expectedBackup)
    assert.ok(fs.existsSync(expectedBackup), '迁移备份应随 cache 一起移动到新数据根')
    const bak = new Database(expectedBackup, { readonly: true })
    try {
      const row = bak.prepare('SELECT library_root FROM libraries WHERE id = 1').get() as {
        library_root: string
      }
      assert.equal(row.library_root, path.join(fx.oldPhoto, 'lib1'), '备份里应保留旧路径')
    } finally {
      bak.close()
    }

    assert.deepEqual(result.before.cache, result.after.cache)
    assert.deepEqual(result.before.photoLib, result.after.photoLib)
  } finally {
    fs.rmSync(fx.dir, { recursive: true, force: true })
  }
})

test('拒绝迁移：已配置 data-dir.txt', () => {
  const fx = makeLegacyProject()
  try {
    fs.writeFileSync(path.join(fx.dir, 'data-dir.txt'), path.join(fx.dir, 'custom-data'), 'utf8')
    assert.throws(() => planDefaultDataRootMigration(fx.dir), /已显式配置数据根/)
  } finally {
    fs.rmSync(fx.dir, { recursive: true, force: true })
  }
})

test('拒绝迁移：data-dir.txt 存在但为空/只有注释', () => {
  const fx = makeLegacyProject()
  try {
    fs.writeFileSync(path.join(fx.dir, 'data-dir.txt'), '# 空配置\n', 'utf8')
    assert.throws(() => planDefaultDataRootMigration(fx.dir), /无效的 data-dir\.txt/)
  } finally {
    fs.rmSync(fx.dir, { recursive: true, force: true })
  }
})

test('拒绝迁移：目标 data/ 非空', () => {
  const fx = makeLegacyProject()
  try {
    fs.mkdirSync(path.join(fx.dir, 'data'), { recursive: true })
    fs.writeFileSync(path.join(fx.dir, 'data', 'keep.txt'), '别覆盖我')
    assert.throws(() => planDefaultDataRootMigration(fx.dir), /目标数据根已存在且非空/)
    assert.equal(fs.readFileSync(path.join(fx.dir, 'data', 'keep.txt'), 'utf8'), '别覆盖我')
  } finally {
    fs.rmSync(fx.dir, { recursive: true, force: true })
  }
})

test('拒绝迁移：缺少旧版 meta.db', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dataroot-empty-'))
  try {
    assert.throws(() => planDefaultDataRootMigration(dir), /未找到旧版默认注册表/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
