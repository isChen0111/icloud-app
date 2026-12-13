/**
 * 云端对齐检查：命令行白名单单测
 *
 * 这是「不会误删云端」的第一道锁。断言分两层：
 *   ① 必须只包含只读参数（only-print-filenames + 探针目录 + cookie）；
 *   ② 任何删除类参数都不允许出现。
 * 将来谁想「顺手加一个」参数，改这里的同时必须过这两条断言。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { buildInventoryArgs, findForbiddenArgs } from './args.js'

const BASE = {
  account: 'someone@example.com',
  probeDir: 'F:\\app\\server\\cache\\lib1\\cloud-probe\\20261205-173000-abcd',
  cookieDir: 'F:\\app\\server\\cache\\lib1\\cookies',
}

test('清单参数：只读 + 指向空探针目录 + 共用 cookie 目录', () => {
  const args = buildInventoryArgs(BASE)
  assert.ok(args.includes('--only-print-filenames'))
  assert.ok(args.includes('--directory'))
  assert.equal(args[args.indexOf('--directory') + 1], BASE.probeDir)
  assert.equal(args[args.indexOf('--cookie-directory') + 1], BASE.cookieDir)
  assert.equal(args[args.indexOf('--domain') + 1], 'cn')
  assert.equal(args[args.indexOf('--username') + 1], BASE.account)
})

test('清单参数不含任何删除 / 写本地 / 限量类参数', () => {
  const args = buildInventoryArgs(BASE)
  assert.deepEqual(findForbiddenArgs(args), [])
  // 显式点名：这些参数一旦出现，语义就不是「列清单」了
  for (const forbidden of [
    '--delete-list',
    '--auto-delete',
    '--delete-after-download',
    '--recent',
    '--until-found',
    '--set-exif-datetime',
  ]) {
    assert.ok(!args.includes(forbidden), `${forbidden} 不应出现在清单命令里`)
  }
})

test('黑名单本身有效：能识别删除类参数（防止正则写空导致永远通过）', () => {
  assert.deepEqual(findForbiddenArgs(['--delete-list', 'x.txt']), ['--delete-list'])
  assert.deepEqual(findForbiddenArgs(['--auto-delete']), ['--auto-delete'])
  assert.deepEqual(findForbiddenArgs(['--delete-after-download']), ['--delete-after-download'])
})
