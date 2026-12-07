/**
 * 空日期目录清理单元测试。
 *
 * 这个动作会**真的删目录**，所以每条不变量都要锁住：删对的和「一件都不能删」同等重要。
 * 下面 6 例覆盖四条安全边界（白名单根、纯数字段、最多三段、rmdir 失败即停），
 * 以及最容易写错的「父级连锁」。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pruneEmptyDateDirs } from './prune.js'
import { walkDir } from './index.js'

/** 建一个临时库根，按给定相对路径创建目录（父级自动建） */
function makeLib(dirs: string[]): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prune-'))
  for (const rel of dirs) fs.mkdirSync(path.join(root, rel), { recursive: true })
  return root
}

function exists(p: string): boolean {
  return fs.existsSync(p)
}

test('空的三级日期目录被删，父级空了继续往上删到根为止', () => {
  const root = makeLib(['icloud/2022/09/06'])
  const removed = pruneEmptyDateDirs(root, [path.join(root, 'icloud/2022/09/06')])

  assert.deepEqual(removed.sort(), ['icloud/2022', 'icloud/2022/09', 'icloud/2022/09/06'])
  // 白名单根本身必须留着：扫描与同步都按 icloud/ 找文件
  assert.ok(exists(path.join(root, 'icloud')))
  assert.ok(!exists(path.join(root, 'icloud/2022')))
  fs.rmSync(root, { recursive: true, force: true })
})

test('自定义目录名一律不碰（段里出现非数字就整条链放弃）', () => {
  const root = makeLib(['import/待整理/v2', 'icloud/婚礼照片'])
  const removed = pruneEmptyDateDirs(root, [
    path.join(root, 'import/待整理/v2'),
    path.join(root, 'icloud/婚礼照片'),
  ])

  assert.deepEqual(removed, [])
  assert.ok(exists(path.join(root, 'import/待整理/v2')))
  assert.ok(exists(path.join(root, 'icloud/婚礼照片')))
  fs.rmSync(root, { recursive: true, force: true })
})

test('同名前缀的兄弟目录不在白名单内（icloud-backup 不是 icloud/）', () => {
  const root = makeLib(['icloud-backup/2022/09/06'])
  const removed = pruneEmptyDateDirs(root, [path.join(root, 'icloud-backup/2022/09/06')])

  assert.deepEqual(removed, [])
  assert.ok(exists(path.join(root, 'icloud-backup/2022/09/06')))
  fs.rmSync(root, { recursive: true, force: true })
})

test('目录里还有文件时不删，且不继续往上删父级', () => {
  const root = makeLib(['icloud/2022/09/06'])
  fs.writeFileSync(path.join(root, 'icloud/2022/09/06/IMG_1.HEIC'), 'x')
  const removed = pruneEmptyDateDirs(root, [path.join(root, 'icloud/2022/09/06')])

  assert.deepEqual(removed, [])
  assert.ok(exists(path.join(root, 'icloud/2022/09/06/IMG_1.HEIC')))
  fs.rmSync(root, { recursive: true, force: true })
})

test('rmdir 失败（被占用/权限）立即停止整条链', () => {
  const root = makeLib(['import/2023/01/15'])
  const attempted: string[] = []
  const removed = pruneEmptyDateDirs(
    root,
    [path.join(root, 'import/2023/01/15')],
    (dir) => {
      attempted.push(path.relative(root, dir).replace(/\\/g, '/'))
      throw Object.assign(new Error('EPERM'), { code: 'EPERM' })
    },
  )

  assert.deepEqual(removed, [])
  // 只尝试了最里面那一级，没有继续往上
  assert.deepEqual(attempted, ['import/2023/01/15'])
  fs.rmSync(root, { recursive: true, force: true })
})

test('超过三段的层级不处理（不是日期目录的形状）', () => {
  const root = makeLib(['icloud/2022/09/06/子目录'])
  const removed = pruneEmptyDateDirs(root, [path.join(root, 'icloud/2022/09/06/子目录')])

  assert.deepEqual(removed, [])
  assert.ok(exists(path.join(root, 'icloud/2022/09/06/子目录')))
  fs.rmSync(root, { recursive: true, force: true })
})

test('端到端：walkDir 收集的空目录 → prune 清理（含嵌套与同级共存）', async () => {
  const root = makeLib([
    'icloud/2021/03/07', // 全空 → 应删（连父级一起）
    'import/2024/12/25', // 全空 → 应删
    'icloud/2022/09/06', // 同级有空目录、也有非空目录 → 只删空的那个
    'icloud/2022/09/11',
  ])
  fs.writeFileSync(path.join(root, 'icloud/2022/09/11/IMG_9.HEIC'), 'x')

  const walked = await walkDir(root)
  const removed = pruneEmptyDateDirs(root, walked.emptyDirs)

  assert.deepEqual(removed.sort(), [
    'icloud/2021',
    'icloud/2021/03',
    'icloud/2021/03/07',
    'icloud/2022/09/06',
    'import/2024',
    'import/2024/12',
    'import/2024/12/25',
  ])
  // 有文件的那天必须完好，父级也必须留着
  assert.ok(exists(path.join(root, 'icloud/2022/09/11/IMG_9.HEIC')))
  assert.ok(exists(path.join(root, 'icloud/2022/09')))
  fs.rmSync(root, { recursive: true, force: true })
})
