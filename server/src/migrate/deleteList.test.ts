/**
 * 视频迁移：delete-list 构造与日志解析单测
 *
 * 这套规则决定「云端会删掉哪一条」。任何一个字错了，后果是「一条都没删」或「删错」，
 * 所以每条分支都要有名字对得上的用例：Tab 分隔、日期时区、不安全文件名、
 * 未命中 / 歧义 / 同名 FIFO 归位。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildDeleteList,
  classifyLine,
  isSafeListFilename,
  isUsableCloudDate,
  mapSucceededToLines,
  parseDeleteLog,
  parseSummary,
  type DeleteEntry,
} from './deleteList.js'

function entry(over: Partial<DeleteEntry> = {}): DeleteEntry {
  return {
    id: over.id ?? 1,
    filename: over.filename ?? 'IMG_4821.MOV',
    size: over.size ?? 336_300_000,
    dateTaken: over.dateTaken ?? '2026-11-18T14:22:31+08:00',
  }
}

test('清单行：严格 Tab 分隔，三段都要原样输出', () => {
  const built = buildDeleteList([entry()])
  assert.equal(built.text, 'IMG_4821.MOV\t336300000\t2026-11-18T14:22:31+08:00\n')
  assert.deepEqual(built.ids, [1])
  assert.equal(built.skipped.length, 0)
})

test('清单行：多份保持入参顺序（行号 = ids 下标 + 1）', () => {
  const built = buildDeleteList([
    entry({ id: 7, filename: 'A.MOV' }),
    entry({ id: 9, filename: 'B.MOV' }),
  ])
  assert.deepEqual(built.ids, [7, 9])
  assert.equal(built.text.split('\n')[0], 'A.MOV\t336300000\t2026-11-18T14:22:31+08:00')
  assert.equal(built.text.split('\n')[1], 'B.MOV\t336300000\t2026-11-18T14:22:31+08:00')
})

test('不安全文件名必须跳过，而不是转义或猜', () => {
  assert.equal(isSafeListFilename('a\tb.MOV'), false)
  assert.equal(isSafeListFilename('a\nb.MOV'), false)
  assert.equal(isSafeListFilename(''), false)
  assert.equal(isSafeListFilename('IMG_0001.MOV'), true)

  const built = buildDeleteList([entry({ id: 3, filename: 'bad\tname.MOV' })])
  assert.equal(built.text, '')
  assert.deepEqual(built.ids, [])
  assert.equal(built.skipped[0].id, 3)
  assert.match(built.skipped[0].reason, /制表符/)
})

test('日期必须带时区偏移（只有日期 / 裸秒数都不行）', () => {
  assert.equal(isUsableCloudDate('2026-11-18T14:22:31+08:00'), true)
  assert.equal(isUsableCloudDate('2026-11-18T06:22:31Z'), true)
  assert.equal(isUsableCloudDate('2026-11-18T14:22:31.123+08:00'), true)
  assert.equal(isUsableCloudDate('2026-11-18'), false)
  assert.equal(isUsableCloudDate('20261118'), false)

  const built = buildDeleteList([entry({ dateTaken: '2026-11-18' })])
  assert.deepEqual(built.ids, [])
  assert.match(built.skipped[0].reason, /时区/)
})

test('大小非法必须跳过（0 字节 / 负数）', () => {
  assert.equal(buildDeleteList([entry({ size: 0 })]).ids.length, 0)
  assert.equal(buildDeleteList([entry({ size: -5 })]).ids.length, 0)
})

test('汇总行：dry-run 用 would_delete，真删用 deleted', () => {
  const dry = parseSummary('would_delete=3 not_found=1 failed=0 ambiguous=0')
  assert.deepEqual(
    { d: dry?.deleted, n: dry?.notFound, f: dry?.failed, a: dry?.ambiguous },
    { d: 3, n: 1, f: 0, a: 0 },
  )
  const real = parseSummary('deleted=5 not_found=0 failed=0 ambiguous=2')
  assert.equal(real?.deleted, 5)
  assert.equal(real?.ambiguous, 2)
  assert.equal(parseSummary('no numbers here'), null)
})

test('单行归类：dry-run 与真删成功、未命中、歧义、失败', () => {
  assert.deepEqual(classifyLine('[DRY RUN] Would delete IMG_4821.MOV in iCloud library PrimarySync'), {
    kind: 'deleted',
    name: 'IMG_4821.MOV',
    dryRun: true,
  })
  assert.deepEqual(classifyLine('Deleted IMG_4821.MOV in iCloud'), {
    kind: 'deleted',
    name: 'IMG_4821.MOV',
    dryRun: false,
  })
  const nf = classifyLine('Not found in iCloud (line 3): IMG_9.MOV 123 taken 2026-01-01T00:00:00+08:00')
  assert.deepEqual(nf, { kind: 'not-found', line: 3 })
  const amb = classifyLine('Ambiguous, 2 assets in iCloud match (line 7): IMG_9.MOV')
  assert.deepEqual(amb, { kind: 'ambiguous', line: 7, candidates: 2 })
  const failed = classifyLine('Could not delete IMG_9.MOV in iCloud: timeout')
  assert.equal(failed.kind, 'failed')
})

test('整段解析：汇总 + 逐行问题都归位', () => {
  const parsed = parseDeleteLog([
    'Starting delete list processing',
    '[DRY RUN] Would delete A.MOV in iCloud library PrimarySync',
    'Not found in iCloud (line 2): B.MOV 100 taken 2026-01-01T00:00:00+08:00',
    'Delete list summary: would_delete=1 not_found=1 failed=0 ambiguous=0',
  ])
  assert.deepEqual(parsed.succeeded, ['A.MOV'])
  assert.equal(parsed.summary?.deleted, 1)
  assert.equal(parsed.summary?.notFound, 1)
  assert.deepEqual(parsed.byLine.get(2), { kind: 'not-found' })
})

test('同名多份按 FIFO 归位：日志只给文件名，也要能对回正确行号', () => {
  const list = [
    entry({ id: 11, filename: 'IMG_0001.MOV' }),
    entry({ id: 12, filename: 'IMG_0001.MOV' }),
  ]
  const hit = mapSucceededToLines([11, 12], list, ['IMG_0001.MOV', 'IMG_0001.MOV'])
  assert.deepEqual([...hit].sort((a, b) => a - b), [11, 12])

  // 只成功一条时，只应归到队列里的第一条，第二条保持「未确认」
  const partial = mapSucceededToLines([11, 12], list, ['IMG_0001.MOV'])
  assert.deepEqual([...partial], [11])
})

test('日志里的名字大小写不影响归位（icloudpd 匹配本身忽略大小写）', () => {
  const list = [entry({ id: 5, filename: 'IMG_Abc.MOV' })]
  const hit = mapSucceededToLines([5], list, ['img_abc.mov'])
  assert.deepEqual([...hit], [5])
})

test('对不上的名字不会被误判成已删', () => {
  const list = [entry({ id: 5, filename: 'IMG_Abc.MOV' })]
  const hit = mapSucceededToLines([5], list, ['SOMETHING_ELSE.MOV'])
  assert.equal(hit.size, 0)
})
