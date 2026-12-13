/**
 * 审计日志（阶段 3.5-B 第 5 项）
 *
 * 三条要点各一个用例：
 *   ① 写进去能读出来，且库与用户都留了**快照**（不只是 id）
 *   ② 按库过滤（「这个库最近被谁动过」是最常问的一句）
 *   ③ 过期清理用的是时间字符串比较，不依赖任何日期函数
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { config } from '../config.js'
import { closeMetaDb, getMetaDb } from '../db/libraries.js'
import { listAudit, purgeOldAudit, recordAudit } from './audit.js'

function useTempMeta(): () => void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-'))
  const original = config.metaDbPath
  closeMetaDb()
  config.metaDbPath = path.join(dir, 'meta.db')
  return () => {
    closeMetaDb()
    config.metaDbPath = original
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      // Windows 偶发占用
    }
  }
}

const base = {
  userId: 1,
  username: 'owner',
  libraryId: 2,
  libraryName: '我的相册',
  action: '删除照片',
  method: 'DELETE',
  path: '/api/assets',
  status: 200,
  ip: '127.0.0.1',
}

test('写入后可读回，且保留用户名与库名快照', () => {
  const done = useTempMeta()
  try {
    recordAudit(base)
    const rows = listAudit()
    assert.equal(rows.length, 1)
    assert.equal(rows[0]!.username, 'owner', '用户名要存快照——用户改名/删除后光有 id 还原不出当时是谁')
    assert.equal(rows[0]!.library_name, '我的相册')
    assert.equal(rows[0]!.action, '删除照片')
    assert.equal(rows[0]!.status, 200)
    // at 必须是定长 ISO 串：过期清理靠它的字典序，格式一变比较就失效
    assert.match(rows[0]!.at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  } finally {
    done()
  }
})

test('按库过滤：只回该库的记录，且倒序（最近的在前）', () => {
  const done = useTempMeta()
  try {
    recordAudit({ ...base, libraryId: 2, action: '同步 iCloud' })
    recordAudit({ ...base, libraryId: 3, libraryName: '公司库', action: '导入照片' })
    recordAudit({ ...base, libraryId: 2, action: '扫描照片库' })

    const lib2 = listAudit({ libraryId: 2 })
    assert.equal(lib2.length, 2)
    assert.deepEqual(
      lib2.map((r) => r.action),
      ['扫描照片库', '同步 iCloud'],
    )
    assert.equal(listAudit({ libraryId: 3 }).length, 1)
  } finally {
    done()
  }
})

test('过期清理：只删超过保留期的记录，其余保留', () => {
  const done = useTempMeta()
  try {
    const stale = new Date(Date.now() - 400 * 24 * 60 * 60 * 1000).toISOString()
    const fresh = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString()
    getMetaDb()
      .prepare(
        `INSERT INTO audit_log (at, user_id, username, library_id, library_name, action, method, path, status, ip)
         VALUES (?, 1, 'owner', 1, '库', '旧操作', 'DELETE', '/api/assets', 200, '::1')`,
      )
      .run(stale)
    recordAudit(base)
    // 手工把刚写的那条改成 10 天前（recordAudit 一律写当前时间）
    getMetaDb().prepare(`UPDATE audit_log SET at = ? WHERE action = ?`).run(fresh, base.action)

    const removed = purgeOldAudit(365)
    assert.equal(removed, 1, '只该删 400 天前那条')
    const left = listAudit()
    assert.equal(left.length, 1)
    assert.equal(left[0]!.action, base.action)
  } finally {
    done()
  }
})

test('写入失败不抛错（注册表还没就绪时不能把主流程带崩）', () => {
  const done = useTempMeta()
  try {
    // 把表删掉制造「写不进去」，recordAudit 必须吞掉异常
    getMetaDb().exec(`DROP TABLE audit_log`)
    assert.doesNotThrow(() => recordAudit(base))
  } finally {
    done()
  }
})
