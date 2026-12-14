/**
 * 扫描期间切库：**一行都不许落到别的库**（2026-12-15 事故的回归闸）
 *
 * 事故：`getDb()` 是「每次属性访问都重新解析当前库」的代理，而扫描是分钟级任务。
 * 早先只有 `lib` 快照护着遍历用的 root/cacheDir，入库那一半跟着全局 `current` 走：
 * 用户在自己的相册扫描到一半时切了库，剩下的 UPSERT 全部写进了**新库**。
 * 现场证据：空库 `33333` 的 `library.db` 里躺着 `我的相册` 的全部 12196 条资产
 * （抽样 200 条路径，200 条在 lib1 下存在、0 条在 lib3 下存在），此后缩略图队列
 * 每次碰到它就是整片 `源文件不存在或无法访问` 的 ERROR。
 *
 * 这个用例只守一条不变量：**扫描开始后切库，任何一条资产行都不出现在新库里**。
 * 修法见 `core/libraryRuntime.ts` 的 `runWithLibrary` 与 `scanner/index.ts` 的
 * `librarySwitchedAway`：整轮钉在快照库的作用域里，切走了就在写库前放弃。
 *
 * 为什么用「轮询进度文案」而不是定时器：切库必须精确落在「遍历与探测都做完了、
 * 入库刚开始」那个窗口里，早一点（扫描还没拍快照）晚一点（入库已写完）都测不出问题。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import sharp from 'sharp'
import { config } from '../config.js'
import { libraryPaths, overridePathsForTest, runWithLibrary } from '../core/libraryRuntime.js'
import { closeDb, getDb } from '../db/index.js'
import { runScan, scanProgress } from './index.js'

const original = {
  root: libraryPaths().root,
  cacheDir: libraryPaths().cacheDir,
  dbPath: libraryPaths().dbPath,
  scanLimit: config.scanLimit,
}

interface Lib {
  root: string
  cacheDir: string
  dbPath: string
}

function makeLib(base: string, name: string): Lib {
  const dir = path.join(base, name)
  const lib: Lib = {
    root: path.join(dir, 'photos'),
    cacheDir: path.join(dir, 'cache'),
    dbPath: path.join(dir, 'cache', 'library.db'),
  }
  fs.mkdirSync(lib.root, { recursive: true })
  fs.mkdirSync(lib.cacheDir, { recursive: true })
  return lib
}

function use(lib: Lib): void {
  overridePathsForTest({ root: lib.root, cacheDir: lib.cacheDir, dbPath: lib.dbPath })
}

function teardown(dir: string): void {
  // 先关连接：Windows 上 WAL 文件被占用会导致删目录失败
  closeDb()
  overridePathsForTest({ root: original.root, cacheDir: original.cacheDir, dbPath: original.dbPath })
  config.scanLimit = original.scanLimit
  fs.rmSync(dir, { recursive: true, force: true })
}

/** 造 N 张真实 JPEG（先用 sharp 生成一张，其余 copyFile —— 只为让扫描有活干，不测画质） */
async function seedPhotos(root: string, count: number): Promise<void> {
  const dayDir = path.join(root, 'icloud', '2026', '01', '02')
  fs.mkdirSync(dayDir, { recursive: true })
  const tmpl = path.join(dayDir, '__tmpl.jpg')
  await sharp({ create: { width: 16, height: 16, channels: 3, background: '#7a7a7a' } })
    .jpeg()
    .toFile(tmpl)
  for (let i = 0; i < count; i++) {
    fs.copyFileSync(tmpl, path.join(dayDir, `IMG_${String(1000 + i)}.JPG`))
  }
  fs.rmSync(tmpl)
}

/** 轮询到条件成立（扫描在拿不到句柄的地方推进，只能靠看进度） */
async function waitFor(pred: () => boolean, timeoutMs: number): Promise<void> {
  const started = Date.now()
  while (!pred()) {
    if (Date.now() - started > timeoutMs) throw new Error('等待扫描进入写入阶段超时')
    await new Promise((resolve) => setImmediate(resolve))
  }
}

function countRows(lib: Lib): number {
  use(lib)
  return (getDb().prepare(`SELECT COUNT(*) AS c FROM assets`).get() as { c: number }).c
}

test('扫描进行中切库：新库里一行都不出现', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'icloud-scan-switch-'))
  const libA = makeLib(dir, 'a')
  const libB = makeLib(dir, 'b')
  config.scanLimit = 0
  const total = 300
  try {
    await seedPhotos(libA.root, total)
    use(libA)

    const running = runScan('manual', { enqueueThumbnails: false })
    // 遍历很快、入库几乎是同步的（元数据在探测阶段已经读进缓存），只有探测段持续得够久、
    // 能稳定命中——而它一定在 `lib` 快照之后。切在这一段，事故版本会把随后的入库写进 B。
    await waitFor(() => scanProgress.message.startsWith('读取实况标识'), 30_000)
    use(libB) // 等价于 applyLibraryPaths()：全局 current 换成 B
    await running

    const rowsInB = countRows(libB)
    const rowsInA = countRows(libA)
    assert.equal(rowsInB, 0, `切库后仍有 ${rowsInB} 行落进了新库（扫描写错库）`)
    // 修好之后有两种正确结局：写完全部（本轮跑在旧库的作用域里）或整轮放弃（写库前就发现切走了）。
    // 唯一不允许的是「一部分行在别的库」。
    const aborted = /已放弃/.test(scanProgress.message)
    assert.ok(
      rowsInA === total || aborted,
      `原库 ${rowsInA}/${total}，文案「${scanProgress.message}」：既没写完也没说明放弃`,
    )
  } finally {
    teardown(dir)
  }
})

/**
 * 钉住的契约（单元级）。
 *
 * 上面那个用例守的是「用户可见的结果」，但它只能证明「写库前发现切走就放弃」这一半；
 * 另一半——**入库过程中切库**——没法用定时器精确命中（入库几乎是同步的，元数据全在
 * 探测阶段进了缓存）。这一半靠 `runWithLibrary` 本身钉住，所以单独测它的契约：
 * 作用域内改全局 current 之后，`getDb()` 解析到的仍是作用域里的库。
 */
test('runWithLibrary：作用域内切库，getDb() 仍解析到作用域里的库', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'icloud-with-lib-'))
  const libA = makeLib(dir, 'a')
  const libB = makeLib(dir, 'b')
  const marker = (): string => {
    const row = getDb().prepare(`SELECT value FROM app_meta WHERE key = 'marker'`).get() as
      { value: string } | undefined
    return row?.value ?? '(无)'
  }
  try {
    use(libA)
    const pathsA = libraryPaths() // 完整快照（含 libraryId / cookieDir）
    getDb().prepare(`INSERT OR REPLACE INTO app_meta (key, value) VALUES ('marker', 'A')`).run()
    use(libB)
    getDb().prepare(`INSERT OR REPLACE INTO app_meta (key, value) VALUES ('marker', 'B')`).run()

    const inside = await runWithLibrary(pathsA, async () => {
      use(libB) // 扫描跑到一半，用户切了库
      return marker()
    })
    assert.equal(inside, 'A', '作用域内被切库后，getDb() 跟着换了库（钉住失效）')
    assert.equal(marker(), 'B', '作用域结束后应回到全局 current')
  } finally {
    teardown(dir)
  }
})
