/**
 * 目录热监听的会话代数测试（R-11）
 *
 * 这里只钉住最容易被"简化"掉的那半条约束：**stopWatcher 必须递增代数**。
 * 真正的端到端行为（stop 之后 chokidar 迟到事件不触发 runScan）依赖 2s 的
 * awaitWriteFinish 与真实扫描，跑起来会污染全局 config/db，不适合放单测；
 * 那部分靠手工验证：切库时后端日志不应出现对新库的 [watcher] 全量扫描。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { libraryPaths, runWithLibrary } from '../core/libraryRuntime.js'
import { testInLibrary as test, overridePathsForTest } from '../test-utils/libraryScope.js'
import {
  consumeSelfUnlink,
  currentWatcherGeneration,
  hasWatcherDeferredDirty,
  isIgnored,
  isIgnoredRelativePath,
  isReadOnlyAccessEvent,
  isWatcherActive,
  isWatcherMaintenance,
  manifestSignatureMatches,
  markSelfMutations,
  markSelfUnlinks,
  normalizeWatchPath,
  selfMutationCount,
  selfUnlinkCount,
  startWatcher,
  stopWatcher,
  supportsNativeRecursiveWatch,
  throttleWait,
} from './watcher.js'

/** chokidar 的 close() 是 fire-and-forget，Windows 上要等句柄真正释放才能删目录 */
function waitHandleRelease(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 150))
}

test('startWatcher 开启新会话，stopWatcher 递增代数作废旧会话（R-11）', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'icloud-watch-'))
  const lib = libraryPaths()
  const prevRoot = lib.root

  t.after(async () => {
    runWithLibrary(lib, () => stopWatcher())
    overridePathsForTest({ root: prevRoot })
    await waitHandleRelease()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  overridePathsForTest({ root: dir })

  const g0 = currentWatcherGeneration()
  startWatcher()
  const g1 = currentWatcherGeneration()
  assert.equal(g1, g0 + 1, 'startWatcher 应开启新会话（代数 +1）')

  stopWatcher()
  const g2 = currentWatcherGeneration()
  assert.equal(
    g2,
    g1 + 1,
    'stopWatcher 必须递增代数：否则换库前已排队的 chokidar 事件仍会调用 scheduleScan，' +
      '1.5s 后对刚切过去的新库白跑一次全量扫描',
  )

  // 停止后再启动：继续开新会话，上一代（g1/g2）永久失效
  startWatcher()
  assert.equal(currentWatcherGeneration(), g2 + 1, 'stop 之后 start 应继续递增，不复用已作废的代数')
})

test('重复 startWatcher 不新开会话（幂等，避免多个 watcher 抢同一目录）', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'icloud-watch-'))
  const lib = libraryPaths()
  const prevRoot = lib.root

  t.after(async () => {
    runWithLibrary(lib, () => stopWatcher())
    overridePathsForTest({ root: prevRoot })
    await waitHandleRelease()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  overridePathsForTest({ root: dir })

  startWatcher()
  const g1 = currentWatcherGeneration()
  startWatcher()
  assert.equal(currentWatcherGeneration(), g1, '第二次 startWatcher 是空操作，不应递增代数')
})

test('startWatcher 运行中切模式原地切换：不递增代数、不关闭监听', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'icloud-watch-'))
  const lib = libraryPaths()
  const prevRoot = lib.root

  t.after(async () => {
    runWithLibrary(lib, () => stopWatcher())
    overridePathsForTest({ root: prevRoot })
    await waitHandleRelease()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  overridePathsForTest({ root: dir })
  startWatcher()
  const g1 = currentWatcherGeneration()
  assert.equal(isWatcherActive(), true)

  // 普通 → 落位采集（同步/导入开始搬运）
  startWatcher(lib, { onSettledFiles: () => {} })
  assert.equal(isWatcherActive(), true, '切到采集模式后监听仍常驻')
  assert.equal(currentWatcherGeneration(), g1, '原地切到采集模式不得 stop/重建底层句柄')

  // 落位采集 → 普通（收尾扫描前切回事件派发）
  startWatcher(lib)
  assert.equal(isWatcherActive(), true, '切回普通监听后监听仍常驻')
  assert.equal(currentWatcherGeneration(), g1, '原地切回普通监听不得 stop/重建底层句柄')
})

test('startWatcher 落位采集模式用 ignorePath 过滤自身写入根，只回调外部落位文件', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'icloud-watch-'))
  const ownRoot = path.join(dir, 'import')
  const externalRoot = path.join(dir, 'icloud')
  fs.mkdirSync(ownRoot, { recursive: true })
  fs.mkdirSync(externalRoot, { recursive: true })
  const lib = libraryPaths()
  const prevRoot = lib.root
  const collected: string[] = []
  const isOwnPath = (absPath: string): boolean => {
    const rel = path.relative(ownRoot, absPath)
    return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel))
  }

  t.after(async () => {
    runWithLibrary(lib, () => stopWatcher())
    overridePathsForTest({ root: prevRoot })
    await waitHandleRelease()
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  overridePathsForTest({ root: dir })
  startWatcher(lib, {
    onSettledFiles: (paths) => collected.push(...paths),
    ignorePath: isOwnPath,
  })

  // 模拟导入自身写入 import/ 根与外部程序往库内写文件：前者必须被过滤，后者正常采集
  fs.writeFileSync(path.join(ownRoot, 'own.jpg'), 'x')
  fs.writeFileSync(path.join(externalRoot, 'external.jpg'), 'x')

  const deadline = Date.now() + 6000
  while (Date.now() < deadline && !collected.some((p) => p.endsWith('external.jpg'))) {
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  await new Promise((resolve) => setTimeout(resolve, 300))
  assert.equal(
    collected.some((p) => p.endsWith('external.jpg')),
    true,
    '外部写入应正常进入落位采集回调',
  )
  assert.equal(
    collected.some((p) => p.endsWith('own.jpg')),
    false,
    'ignorePath 命中的自身写入根文件不得进入落位采集回调',
  )
})

/**
 * 最小触发间隔的闸门语义。
 *
 * 真实定时器测不动（2s awaitWriteFinish + 1.5s 防抖 + 一次全库扫描），所以把闸门
 * 抽成纯函数后直接钉边界值：这四条正好覆盖「本会话还没派发过 / 需要补等 / 已过间隔 /
 * 关闭闸门」四种情形，任何一条写反都会立刻变红。
 */
test('throttleWait：距上次派发不足最小间隔时补足等待，其余情况立即放行', () => {
  assert.equal(throttleWait(1_000, 0, 5_000), 0, '本会话从未派发过 → 立即放行')
  assert.equal(throttleWait(1_000, 900, 5_000), 4_900, '刚派发 0.1s → 还要再等 4.9s')
  assert.equal(throttleWait(10_000, 900, 5_000), 0, '已超过最小间隔 → 立即放行')
  assert.equal(throttleWait(1_000, 900, 0), 0, '间隔配 0 表示关闭闸门')
})

/**
 * `.part` 必须被忽略：导入的原子写是「先写 <目标名>.<pid>-<rand>.part 再 rename」，
 * 不以点开头、不在 thumbs/tmp 里，旧规则会放它进来 —— 每个导入文件因此产生两次
 * 事件，而 awaitWriteFinish 会为每个待确认文件每 100ms 轮询一次、连查 2s。
 */
test('isIgnored：原子写的 .part 中间文件不触发扫描，正常媒体文件不受影响', () => {
  assert.equal(isIgnored(path.join('lib', '2024', '09', '13', 'IMG_1.jpg.12345-a1b2c3.part')), true)
  assert.equal(isIgnored(path.join('lib', '2024', '09', '13', 'IMG_1.jpg')), false)
  assert.equal(isIgnored(path.join('lib', '2024', '09', '13', 'IMG_1.HEIC')), false)
  // 目录不能被误杀：否则目录内事件全部丢失
  assert.equal(isIgnored(path.join('lib', 'import')), false)
  assert.equal(isIgnored(path.join('lib', '.DS_Store')), true)
})

test('isIgnoredRelativePath：原生递归监听事件按路径每一段过滤隐藏目录与缓存目录', () => {
  assert.equal(isIgnoredRelativePath('icloud/2026/01/02/IMG_1.jpg'), false)
  assert.equal(isIgnoredRelativePath('import/2026/01/02/IMG_1.HEIC'), false)
  assert.equal(isIgnoredRelativePath('.hidden/2026/IMG_1.jpg'), true, '隐藏目录整棵子树都应忽略')
  assert.equal(isIgnoredRelativePath('icloud/thumbs/1.webp'), true, '缓存目录事件应忽略')
  assert.equal(isIgnoredRelativePath('import/IMG_1.jpg.12345-a1b2c3.part'), true, '原子写中间文件应忽略')
  assert.equal(isIgnoredRelativePath('./icloud/2026/IMG_1.jpg'), false, '路径前缀 ./ 不应误判为隐藏')
})

test('supportsNativeRecursiveWatch：Windows 与 macOS 走原生递归，Linux 交给 chokidar 兜底', () => {
  assert.equal(supportsNativeRecursiveWatch('win32'), true)
  assert.equal(supportsNativeRecursiveWatch('darwin'), true)
  assert.equal(supportsNativeRecursiveWatch('linux'), false)
})

/**
 * 自删白名单（删除接口 → 热监听）
 *
 * 为什么要有它：`/api/assets/delete` 在同一请求里删了文件 + DB 行 + FTS + 缩略图，
 * 返回时库与 DB 已一致；紧随其后那轮扫描必然「新增 0 / 孤儿 0」，纯空转约 10s，
 * 期间还 409 拦掉删照片、切库、删库。删 5 张就是 5 轮。
 *
 * 这里只钉消费语义与登记入口；「吞掉后不再派发扫描」依赖真 chokidar + 2s
 * awaitWriteFinish，手工验证（删一张照片后日志不应出现 [watcher] 全量扫描）。
 */
test('consumeSelfUnlink：命中消费一次，重复标记按计数递减，路径需归一后比对', () => {
  const abs = path.join(os.tmpdir(), 'Lib', '2024', '09', 'IMG_1.HEIC')

  const m = new Map<string, number>([[normalizeWatchPath(abs), 1]])
  assert.equal(consumeSelfUnlink(m, abs), true, '命中应吞掉事件')
  assert.equal(m.size, 0, '计数归零后必须删键，否则白名单只涨不清')
  assert.equal(consumeSelfUnlink(m, abs), false, '已消费过 → 视为外部删除，照旧派发扫描')

  const m2 = new Map<string, number>([[normalizeWatchPath(abs), 2]])
  assert.equal(consumeSelfUnlink(m2, abs), true)
  assert.equal(m2.get(normalizeWatchPath(abs)), 1, '同一路径标记两次要能各消费一次')
  assert.equal(consumeSelfUnlink(m2, abs), true)
  assert.equal(m2.size, 0)

  // Windows 上 chokidar 上报的盘符/大小写可能与本机写法不同，归一后必须仍能命中
  const m3 = new Map<string, number>([[normalizeWatchPath(abs), 1]])
  assert.equal(consumeSelfUnlink(m3, abs.toUpperCase()), true, '大小写不同仍应命中')
  assert.equal(consumeSelfUnlink(m3, path.join(os.tmpdir(), 'Lib', 'other.HEIC')), false, '未登记路径不命中')
})

test('markSelfUnlinks：忽略空值、同一路径只占一个键，stopWatcher 清空', () => {
  stopWatcher() // 清掉上一例可能留下的状态
  const abs = path.join(os.tmpdir(), 'Lib', '2024', 'IMG_2.HEIC')

  markSelfUnlinks([abs, abs, null, undefined])
  assert.equal(selfUnlinkCount(), 1, '同一路径只占一个键；null/undefined 不登记')

  markSelfUnlinks([path.join(os.tmpdir(), 'Lib', '2024', 'IMG_3.HEIC')])
  assert.equal(selfUnlinkCount(), 2)

  markSelfUnlinks([null, undefined])
  assert.equal(selfUnlinkCount(), 2, '整批都是空值时不应新建/清空任何状态')

  stopWatcher()
  assert.equal(selfUnlinkCount(), 0, '换库/停监听必须清空：跨库路径无意义，停久了也会误吞')
})

/**
 * 只读访问误触发修复：
 * Windows 生成缩略图读取源文件会更新 LastAccessTime，fs.watch 上报 change，
 * 但 size + mtime 未变；与清单比对一致时应吞掉，不应触发全库扫描。
 */
test('manifestSignatureMatches：size 与截断后的 mtime 都一致才算只读访问', () => {
  const stat = { size: 1234, mtimeMs: 1_700_000_000_000.987 }
  assert.equal(manifestSignatureMatches({ size: 1234, mtime_ms: 1_700_000_000_000 }, stat), true)
  assert.equal(manifestSignatureMatches({ size: 1233, mtime_ms: 1_700_000_000_000 }, stat), false)
  assert.equal(manifestSignatureMatches({ size: 1234, mtime_ms: 1_699_999_999_999 }, stat), false)
  assert.equal(manifestSignatureMatches(undefined, stat), false, '清单无记录按变化处理')
  assert.equal(manifestSignatureMatches(null, stat), false)
})

test('isReadOnlyAccessEvent：清单签名一致才忽略；变化/新增/越界/查询失败一律保守触发扫描', (t) => {
  const db = new Database(':memory:')
  t.after(() => db.close())
  db.exec(`
    CREATE TABLE media_manifest (
      rel_path TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      size INTEGER NOT NULL,
      mtime_ms INTEGER NOT NULL
    )
  `)
  const root = path.join(os.tmpdir(), 'icloud-watch-lib')
  const absPath = path.join(root, 'icloud', '2025', '10', '11', 'IMG_4161.MOV')
  db.prepare(`INSERT INTO media_manifest (rel_path, kind, size, mtime_ms) VALUES (?, ?, ?, ?)`).run(
    'icloud/2025/10/11/IMG_4161.MOV',
    'video',
    41_000_000,
    1_700_000_000_000,
  )
  const unchanged = { size: 41_000_000, mtimeMs: 1_700_000_000_000.8 }

  assert.equal(isReadOnlyAccessEvent(db, root, absPath, unchanged), true, '仅访问时间变化应忽略')
  assert.equal(
    isReadOnlyAccessEvent(db, root, absPath, { size: 41_000_001, mtimeMs: unchanged.mtimeMs }),
    false,
    '大小变化应触发扫描',
  )
  assert.equal(
    isReadOnlyAccessEvent(db, root, absPath, { size: unchanged.size, mtimeMs: unchanged.mtimeMs + 1 }),
    false,
    'mtime 变化应触发扫描',
  )
  assert.equal(
    isReadOnlyAccessEvent(db, root, path.join(root, 'icloud', '2025', 'new.MOV'), unchanged),
    false,
    '清单无记录的新文件应触发扫描',
  )
  assert.equal(
    isReadOnlyAccessEvent(db, path.join(os.tmpdir(), 'other-root'), absPath, unchanged),
    false,
    '路径不在库根下不应误判',
  )

  const emptyDb = new Database(':memory:')
  t.after(() => emptyDb.close())
  assert.equal(
    isReadOnlyAccessEvent(emptyDb, root, absPath, unchanged),
    false,
    '清单表缺失/查询失败时保守触发扫描',
  )
})

test('markSelfMutations：登记搬迁源/目标路径，stopWatcher 清空', () => {
  stopWatcher()
  const src = path.join(os.tmpdir(), 'Lib', 'icloud', '2024', 'IMG_7.MOV')
  const dst = path.join(os.tmpdir(), 'Lib', 'import', '2024', 'IMG_7.MOV')

  markSelfMutations([src, dst, src, null, undefined])
  assert.equal(selfMutationCount(), 2, '同一路径去重；null/undefined 不登记')

  markSelfMutations([null, undefined])
  assert.equal(selfMutationCount(), 2, '整批空值不应改动已有登记')

  stopWatcher()
  assert.equal(selfMutationCount(), 0, '停监听必须清空自身搬迁白名单')
})

test('watcher 维护模式：原地切换、屏蔽自身搬迁，外部变更延迟到退出后补扫', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'icloud-watch-maint-'))
  const loadDir = path.join(dir, 'icloud')
  const importDir = path.join(dir, 'import')
  fs.mkdirSync(loadDir, { recursive: true })
  fs.mkdirSync(importDir, { recursive: true })
  const lib = libraryPaths()
  const prevRoot = lib.root
  const prevId = lib.libraryId

  t.after(async () => {
    runWithLibrary(lib, () => stopWatcher())
    overridePathsForTest({ root: prevRoot, libraryId: prevId })
    await waitHandleRelease()
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  overridePathsForTest({ root: dir, libraryId: 4242 })
  startWatcher(lib)
  const gen = currentWatcherGeneration(lib)
  assert.equal(isWatcherActive(lib), true)

  // 普通 → 维护：不递增代数、不关闭监听
  startWatcher(lib, { deferScans: true })
  assert.equal(isWatcherMaintenance(lib), true)
  assert.equal(currentWatcherGeneration(lib), gen, '进入维护模式必须原地切换')
  assert.equal(hasWatcherDeferredDirty(lib), false)

  // 自身搬迁的源路径/目标路径事件应被屏蔽，不产生 deferred dirty
  const moved = path.join(importDir, 'moved.MOV')
  markSelfMutations([path.join(loadDir, 'moved.MOV'), moved])
  fs.writeFileSync(moved, 'self-move')
  await new Promise((resolve) => setTimeout(resolve, 2600))
  assert.equal(hasWatcherDeferredDirty(lib), false, '登记为自身搬迁的路径不应触发延迟补扫')

  // 外部写入必须被记录，但维护模式下不派发扫描
  fs.writeFileSync(path.join(loadDir, 'external.MOV'), 'external-change')
  const deadline = Date.now() + 7000
  while (Date.now() < deadline && !hasWatcherDeferredDirty(lib)) {
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  assert.equal(hasWatcherDeferredDirty(lib), true, '维护模式期间外部变更应累积 deferred dirty')

  // 退出维护：恢复普通监听并交给调度器补扫（同样原地切换，不换句柄）
  startWatcher(lib)
  assert.equal(isWatcherMaintenance(lib), false)
  assert.equal(currentWatcherGeneration(lib), gen, '退出维护模式必须原地切换')
  assert.equal(hasWatcherDeferredDirty(lib), false, '退出时 deferred dirty 应转交调度器')

  // 立即停掉，避免测试作用域里真的派发一轮扫描
  stopWatcher(lib)
})
