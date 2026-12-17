/**
 * 三个共用件测试（阶段 2-5）
 *
 * 抽出共用件的风险在于「抽的时候顺手改了行为」——扫描与导入两条链路的正确性
 * 都压在这几行上（删孤儿、导入白名单、事件循环让出）。这里守的是**行为等价**：
 * 与抽出前的实现逐条对齐，而不是重新发明一套期望。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { IMAGE_EXTS, VIDEO_EXTS, isHeicName, mediaKindOf } from './mediaTypes.js'
import { yieldEvery, yieldToEventLoop } from './async.js'
import { walkDir, walkDirPool } from './fsWalk.js'

test('mediaKindOf：图片 / 视频 / 非媒体', () => {
  assert.equal(mediaKindOf('/a/b/IMG_0001.HEIC'), 'image')
  assert.equal(mediaKindOf('a.heic'), 'image')
  assert.equal(mediaKindOf('a.JPG'), 'image')
  assert.equal(mediaKindOf('a.HEIF'), 'image')
  assert.equal(mediaKindOf('a.jpeg'), 'image')
  assert.equal(mediaKindOf('a.png'), 'image')
  assert.equal(mediaKindOf('a.gif'), 'image')
  assert.equal(mediaKindOf('a.tiff'), 'image')

  assert.equal(mediaKindOf('IMG_0001.MOV'), 'video')
  assert.equal(mediaKindOf('a.mp4'), 'video')
  assert.equal(mediaKindOf('a.m4v'), 'video')
  assert.equal(mediaKindOf('a.avi'), 'video')

  assert.equal(mediaKindOf('a.txt'), null)
  assert.equal(mediaKindOf('README'), null)
  assert.equal(mediaKindOf('a.heic.bak'), null)
  assert.equal(mediaKindOf(''), null)
})

test('mediaKindOf：无扩展名的裸名字（readdir 读到的 .heic 隐藏文件）也能判出来', () => {
  // 抽出前两条链路都靠「extname 为空则拿整个 basename 再查表」兜底，这里确认没漏
  assert.equal(mediaKindOf('.heic'), 'image')
  assert.equal(mediaKindOf('.mov'), 'video')
})

test('isHeicName：只看 heic/heif，大小写不敏感', () => {
  assert.equal(isHeicName('a.HEIC'), true)
  assert.equal(isHeicName('a.heif'), true)
  assert.equal(isHeicName('a.jpg'), false)
})

test('扩展名白名单与抽取前一致（分叉就等于「导入算照片、扫描不算」）', () => {
  assert.deepEqual([...IMAGE_EXTS].sort(), ['.gif', '.heic', '.heif', '.jpeg', '.jpg', '.png', '.tiff'])
  assert.deepEqual([...VIDEO_EXTS].sort(), ['.avi', '.m4v', '.mov', '.mp4'])
})

test('yieldEvery：只在整数倍让出，<=0 不让出', async () => {
  // 通过 setImmediate 的执行顺序观察「是否真的让出过」
  const events: string[] = []
  for (let i = 1; i <= 5; i++) {
    const yielded = yieldEvery(i, 2)
    // 让出过的 Promise 不会在同步阶段结束，用 resolved 标记顺序
    events.push(`sync${i}`)
    await yielded
    events.push(`after${i}`)
  }
  assert.deepEqual(events, [
    'sync1',
    'after1',
    'sync2',
    'after2',
    'sync3',
    'after3',
    'sync4',
    'after4',
    'sync5',
    'after5',
  ])

  // 间隔为 0 / 负数：直接返回，不排 setImmediate
  let scheduled = false
  const realSetImmediate = globalThis.setImmediate
  globalThis.setImmediate = ((fn: () => void) => {
    scheduled = true
    return realSetImmediate(fn)
  }) as typeof setImmediate
  try {
    await yieldEvery(10, 0)
    await yieldEvery(10, -5)
    assert.equal(scheduled, false, '间隔 <= 0 时不应让出')
    await yieldEvery(10, 5)
    assert.equal(scheduled, true, '整数倍时应让出')
  } finally {
    globalThis.setImmediate = realSetImmediate
  }
})

test('yieldToEventLoop：让出后同步代码先跑完', async () => {
  const order: string[] = []
  const p = yieldToEventLoop().then(() => order.push('microtask'))
  order.push('sync')
  await p
  assert.deepEqual(order, ['sync', 'microtask'])
})

test('walkDir：空目录记入 emptyDirs，隐藏目录跳过，文件不按扩展名筛', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fswalk-'))
  try {
    fs.mkdirSync(path.join(root, '2026', '08', '14'), { recursive: true })
    fs.writeFileSync(path.join(root, '2026', '08', '14', 'A.HEIC'), 'x')
    fs.writeFileSync(path.join(root, '2026', '08', '14', 'notes.txt'), 'x')
    fs.mkdirSync(path.join(root, '.git'))
    fs.writeFileSync(path.join(root, '.git', 'ignored.json'), 'x')
    fs.mkdirSync(path.join(root, 'empty-dir'))

    const result = await walkDir(root)
    const rel = result.files.map((f) => path.relative(root, f).replace(/\\/g, '/')).sort()
    assert.deepEqual(rel, ['2026/08/14/A.HEIC', '2026/08/14/notes.txt'], '文件全收，扩展名由调用方筛')
    assert.equal(result.errors.length, 0)
    assert.ok(
      result.emptyDirs.some((d) => d.endsWith('empty-dir')),
      '空目录要单独收集（扫描收尾靠它清理）',
    )
    assert.ok(!result.emptyDirs.some((d) => d.includes('.git')), '隐藏目录不进入遍历，也就不该出现在空目录里')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('walkDir：目录不存在只是记 errors，不抛', async () => {
  const missing = path.join(os.tmpdir(), `not-exist-${Date.now()}`)
  const result = await walkDir(missing)
  assert.deepEqual(result.files, [])
  assert.equal(result.errors.length, 1)
  assert.match(result.errors[0], /ENOENT/)
})

test('walkDirPool：并发遍历与 walkDir 口径一致，onFile 每个文件恰好回调一次', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fswalk-pool-'))
  try {
    fs.mkdirSync(path.join(root, '2026', '08', '14'), { recursive: true })
    fs.writeFileSync(path.join(root, '2026', '08', '14', 'A.HEIC'), 'x')
    fs.writeFileSync(path.join(root, '2026', '08', '14', 'notes.txt'), 'x')
    fs.mkdirSync(path.join(root, '.hidden'))
    fs.writeFileSync(path.join(root, '.hidden', 'ignored.json'), 'x')
    fs.mkdirSync(path.join(root, 'empty-dir'))

    const seen: string[] = []
    const [serial, pooled] = await Promise.all([
      walkDir(root),
      walkDirPool(root, {
        concurrency: 8,
        onFile: (full) => {
          seen.push(full)
        },
      }),
    ])

    const norm = (files: string[]) => files.map((f) => path.relative(root, f).replace(/\\/g, '/')).sort()
    assert.deepEqual(norm(pooled.files), norm(serial.files), '文件集合一致')
    assert.deepEqual(norm(pooled.files), ['2026/08/14/A.HEIC', '2026/08/14/notes.txt'])
    assert.equal(pooled.errors.length, 0)
    assert.equal(pooled.emptyDirs.length, 1)
    assert.ok(pooled.emptyDirs[0]!.endsWith('empty-dir'))
    assert.deepEqual(norm(seen), norm(pooled.files), 'onFile 回调覆盖所有文件且不重复')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('walkDirPool：目录不存在只记 errors，不抛', async () => {
  const missing = path.join(os.tmpdir(), `not-exist-pool-${Date.now()}`)
  const result = await walkDirPool(missing, { concurrency: 4 })
  assert.deepEqual(result.files, [])
  assert.equal(result.errors.length, 1)
  assert.match(result.errors[0], /ENOENT/)
})

test('walkDirPool：指向目录的链接计入 errors，不静默跳过（与 walkDir 同口径）', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fswalk-pool-link-'))
  const target = path.join(root, 'real')
  const link = path.join(root, 'linked')
  fs.mkdirSync(target, { recursive: true })
  fs.writeFileSync(path.join(target, 'IMG_2.HEIC'), 'x')
  try {
    fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir')
  } catch {
    try {
      fs.unlinkSync(link)
    } catch {
      /* 链接未创建成功 */
    }
    fs.rmSync(root, { recursive: true, force: true })
    t.skip('当前环境无创建符号链接的权限')
    return
  }
  try {
    const result = await walkDirPool(root, { concurrency: 8 })
    assert.equal(result.errors.length, 1)
    assert.match(result.errors[0], /symbolic link/)
    assert.equal(result.files.length, 1)
  } finally {
    try {
      fs.unlinkSync(link)
    } catch {
      /* 已不存在 */
    }
    fs.rmSync(root, { recursive: true, force: true })
  }
})
