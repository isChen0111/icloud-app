/**
 * icloudpd 云端删除适配：删除命令参数白名单单测
 *
 * 这是「唯一会写云端」的命令行，白名单必须被测试钉死：
 * 任何人想顺手加一个 `--auto-delete`（清空最近删除）都会在这里红。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  assertSafeDeleteArgs,
  buildDeleteArgs,
  findForbiddenDeleteArgs,
  FORBIDDEN_DELETE_FLAGS,
} from './deleteArgs.js'

const base = {
  account: 'someone@example.com',
  directory: 'C:/tmp/empty',
  cookieDir: 'C:/tmp/cookie',
  listPath: 'C:/tmp/delete-list.txt',
  max: 100,
}

test('dry-run：参数完整且只读', () => {
  const args = buildDeleteArgs({ ...base, dryRun: true })
  assert.deepEqual(args, [
    '--username',
    'someone@example.com',
    '--directory',
    'C:/tmp/empty',
    '--domain',
    'cn',
    '--cookie-directory',
    'C:/tmp/cookie',
    '--delete-list',
    'C:/tmp/delete-list.txt',
    '--delete-list-max',
    '100',
    '--dry-run',
  ])
  assert.deepEqual(findForbiddenDeleteArgs(args), [])
})

test('真删：不带 --dry-run，其余一致', () => {
  const args = buildDeleteArgs({ ...base, dryRun: false })
  assert.equal(args.includes('--dry-run'), false)
  assert.equal(args[args.indexOf('--delete-list-max') + 1], '100')
})

test('永远不出现「清空最近删除」与「下载后删除」', () => {
  const args = buildDeleteArgs({ ...base, dryRun: false })
  for (const flag of FORBIDDEN_DELETE_FLAGS) {
    assert.equal(args.includes(flag), false, `${flag} 不该出现`)
  }
})

test('assertSafeDeleteArgs 挡下禁止参数', () => {
  assert.throws(() => assertSafeDeleteArgs(['--username', 'a', '--auto-delete']), /禁止/)
  assert.throws(() => assertSafeDeleteArgs(['--delete-after-download']), /禁止/)
  // 不在禁止集、也不在白名单里的未知参数，同样要挡下
  assert.throws(() => assertSafeDeleteArgs(['--screenshot-directory']), /白名单/)
})

test('assertSafeDeleteArgs 放行合法参数（值里带 -- 也不误伤）', () => {
  const args = buildDeleteArgs({ ...base, listPath: 'C:/tmp/--weird--/list.txt', dryRun: true })
  assert.doesNotThrow(() => assertSafeDeleteArgs(args))
})
