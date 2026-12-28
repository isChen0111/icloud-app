/**
 * 删除云端那一半的判定单测。
 *
 * 全部围绕**数据安全**：云端没删成功的，本地一律不能删。
 * 用注入的假 runner 伪造 icloudpd 日志，不碰网络、不碰真实云端、不依赖真实 meta.db
 * （库信息与临时目录都从参数注入，测试换台机器也能跑）。
 *
 * 判定契约（与 cloudRemoval.ts 文件头一致）：
 *   失败的行由 `(line N)` 指出，成功的行不带行号 → 成功 = 全部行 − 失败行。
 */
import { testInLibrary as test } from '../test-utils/libraryScope.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeCloudCopies, cloudReady, type RemovalAsset } from './cloudRemoval.js'
import { config } from '../config.js'
import { closeMetaDb, getLibraryById, getMetaDb } from '../db/libraries.js'
import { libraryPathsOf, runWithLibrary } from '../core/libraryRuntime.js'
import type { CloudDeleteResult } from '../icloudpd/cloudDelete.js'

/** 构造一条资产；默认是云端目录的普通照片 */
function asset(over: Partial<RemovalAsset> = {}): RemovalAsset {
  const filePath = over.filePath ?? `icloud/2026/10/01/${over.filename ?? 'IMG_0001.HEIC'}`
  return {
    id: over.id ?? 1,
    filename: over.filename ?? 'IMG_0001.HEIC',
    filePath,
    // 默认给个假绝对路径：默认 verify 被注入成「永远可信」，这里不会被 stat
    absPath: over.absPath ?? path.join('C:/fake-lib', filePath),
    liveVideo: over.liveVideo ?? null,
    size: over.size ?? 1000,
    mtime: over.mtime ?? null,
    dateTaken: over.dateTaken ?? '2026-10-01T10:00:00+08:00',
    source: over.source ?? 'icloud',
  }
}

type RowResult = 'deleted' | 'not-found' | 'ambiguous' | 'failed'

/**
 * 假 icloudpd：按**行号**决定每行的结果，并用真实日志文案回放。
 *
 * 按行号而不是按文件名，是因为真实日志里「同名两份」必须能分别给结论——
 * 这正是 FIFO 按名对位错配的场景，测试要能压出来。
 */
function fakeRunner(outcomeAt: (index: number, name: string) => RowResult = () => 'deleted') {
  const calls: { dryRun: boolean; listText: string }[] = []
  const runner = async (input: { listPath: string; dryRun: boolean }): Promise<CloudDeleteResult> => {
    const listText = fs.readFileSync(input.listPath, 'utf8')
    calls.push({ dryRun: input.dryRun, listText })
    const rows = listText.split('\n').filter(Boolean)
    const lines: string[] = []
    let deleted = 0
    let notFound = 0
    let failed = 0
    let ambiguous = 0
    rows.forEach((row, i) => {
      const name = row.split('\t')[0]
      const r = outcomeAt(i, name)
      if (r === 'deleted') {
        lines.push(`Deleted ${name} in iCloud`)
        deleted++
      } else if (r === 'not-found') {
        lines.push(`Not found in iCloud (line ${i + 1}): ${name} 1000 taken 2026-10-01T02:00:00+00:00`)
        notFound++
      } else if (r === 'ambiguous') {
        lines.push(`Ambiguous, 2 assets in iCloud match (line ${i + 1}): ${name} 1000`)
        ambiguous++
      } else {
        lines.push(`Could not delete ${name} (line ${i + 1}): Sync zone CAS Op-Lock failed`)
        failed++
      }
    })
    lines.push(
      `Delete list summary: deleted=${deleted} not_found=${notFound} failed=${failed} ambiguous=${ambiguous}`,
    )
    return {
      exitCode: deleted === rows.length ? 0 : 1,
      lines,
      stderrTail: [],
      timedOut: false,
    }
  }
  return { runner, calls }
}

/** 在临时目录里跑一次删除，跑完清掉（不写真实 cache） */
type RemovalOpts = NonNullable<Parameters<typeof removeCloudCopies>[1]>

async function runIn(assets: RemovalAsset[], runner: RemovalOpts['runner'], over: RemovalOpts = {}) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'del-test-'))
  try {
    return await removeCloudCopies(assets, {
      runner,
      ready: () => ({ ok: true }),
      cloudEnv: { account: 'test@example.com', cookieDir: path.join(tmpRoot, 'cookie') },
      tmpRoot,
      // 这些用例测的是「云端日志怎么判」，默认本机副本可信；本机不可信的用例自己覆盖这一项
      verify: () => ({ ok: true }),
      ...over,
    })
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  }
}

/**
 * 本机副本不可信 → 一个请求都不该发给云端（P0-1 的回归防线）。
 *
 * 真实事故链：照片盘没挂载 → DB 行与缩略图都还在 → 用户勾「同时删云端」→
 * 云端删掉 → 本地 unlink 抛 ENOENT 被当成成功 → 30 天后两端都没有。
 * 所以这里断言的不是「有没有报错」，而是 **icloudpd 有没有被调用过**。
 */
test('本机副本不可信 → 不发云端请求、本地也不删，判 skipped-local-missing', async () => {
  const { runner, calls } = fakeRunner()
  const res = await runIn([asset({ id: 7 })], runner, {
    verify: () => ({ ok: false, reason: '本机文件不存在（可能未挂载、已被移动或删除）' }),
  })
  assert.equal(calls.length, 0, '本机不可信时不允许调用 icloudpd')
  assert.equal(res.checked, 0)
  assert.equal(res.cloudDeleted, 0)
  assert.deepEqual(res.localDeletable, [], '不可删本地：否则会变成「本地没了、云端还在」')
  assert.equal(res.outcomes[0].cloud, 'skipped-local-missing')
  assert.match(res.outcomes[0].note ?? '', /云端原片未删除/)
  assert.equal(res.error, undefined, '单条不可信不是整体失败，不阻塞同批其它条目')
})

test('部分不可信：可信的照常删，不可信的单独标出（不因一条整批放弃）', async () => {
  const { runner, calls } = fakeRunner()
  const res = await runIn([asset({ id: 1 }), asset({ id: 2, filename: 'IMG_0002.HEIC' })], runner, {
    verify: (a) =>
      a.id === 2 ? { ok: false, reason: '本机文件大小已变（索引 1000 → 实际 999）' } : { ok: true },
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].listText.split('\n').filter(Boolean).length, 1, '清单里只能有可信的那一条')
  assert.ok(!calls[0].listText.includes('IMG_0002.HEIC'))
  assert.equal(res.checked, 1)
  assert.equal(res.cloudDeleted, 1)
  assert.deepEqual(res.localDeletable, [1])
  assert.equal(res.outcomes.find((o) => o.id === 2)?.cloud, 'skipped-local-missing')
})

test('import 组：完全不进云端流程，本地照常可删', async () => {
  const { runner, calls } = fakeRunner()
  const res = await runIn([asset({ id: 5, source: 'import' })], runner)
  assert.equal(calls.length, 0, '不该起任何云端进程')
  assert.deepEqual(res.localDeletable, [5])
  assert.equal(res.outcomes[0].cloud, 'skipped')
  assert.equal(res.checked, 0)
})

test('混合选区：import 组不会被云端流程漏掉（早期真 bug 的回归用例）', async () => {
  // 照片墙同时选中云端目录与导入目录的照片。实现早期把 localDeletable
  // 初始化成「有云端组就清空成 []」，导入目录那几张被悄悄漏掉不删。
  const { runner } = fakeRunner()
  const res = await runIn(
    [asset({ id: 21 }), asset({ id: 22, source: 'import', filename: 'VID_1.MOV' }), asset({ id: 23 })],
    runner,
  )
  assert.ok(res.localDeletable.includes(21), '云端组（云端有）应可删')
  assert.ok(res.localDeletable.includes(22), 'import 组必须可删，不能被云端流程带偏')
  assert.ok(res.localDeletable.includes(23), '云端组应可删')
  assert.equal(res.cloudDeleted, 2, '只有云端组的两条真删云端')
  assert.equal(res.checked, 2, '交给云端的只有云端组')
})

test('单趟执行：不再有 dry-run，一次调用完成', async () => {
  const { runner, calls } = fakeRunner()
  const res = await runIn([asset({ id: 7 })], runner)
  assert.equal(calls.length, 1, '只应起一次云端进程（去掉预检）')
  assert.equal(calls[0].dryRun, false)
  assert.equal(res.cloudDeleted, 1)
  assert.deepEqual(res.localDeletable, [7])
  assert.equal(res.outcomes[0].cloud, 'deleted')
})

test('实况只写一行：清单里不能出现 _HEVC.MOV（那是同一资产的附属资源）', async () => {
  // 补视频行会必然 Not found，进而触发 icloudpd 全库重扫（实测 15 秒 → 4 分 43 秒）。
  const { runner, calls } = fakeRunner()
  const res = await runIn(
    [asset({ id: 10, filename: 'IMG_0100.HEIC', liveVideo: 'icloud/2026/12/09/IMG_0100_HEVC.MOV' })],
    runner,
  )
  const listText = calls[0].listText
  assert.equal(listText.split('\n').filter(Boolean).length, 1, '实况也只写主图一行')
  assert.doesNotMatch(listText, /_HEVC/, '清单里不能有 _HEVC.MOV')
  assert.equal(res.cloudDeleted, 1)
  assert.deepEqual(res.localDeletable, [10])
})

test('同名两份：按行号判定，不会把成功的结论安到另一行上', async () => {
  // 库里真实存在同名的两份（不同大小/日期）。第 1 行成功、第 2 行云端没有。
  // 旧实现按文件名 FIFO 出队，会把「Not found」那行错配成成功。
  const { runner } = fakeRunner((i) => (i === 0 ? 'deleted' : 'not-found'))
  const res = await runIn(
    [
      asset({ id: 31, filename: 'IMG_0104.HEIC', size: 2674214 }),
      asset({ id: 32, filename: 'IMG_0104.HEIC', size: 1073448, dateTaken: '2025-06-25T18:56:23+08:00' }),
    ],
    runner,
  )
  assert.equal(res.outcomes[0].cloud, 'deleted', '第 1 行确实删了')
  assert.equal(res.outcomes[1].cloud, 'missing', '第 2 行云端没有')
  assert.equal(res.cloudDeleted, 1)
  assert.ok(res.localDeletable.includes(31))
  assert.ok(res.localDeletable.includes(32), '单条 not-found 仍可删本地（云端确实没这份）')
})

test('单条 not-found → 云端本来就没有，可删本地', async () => {
  const { runner } = fakeRunner((i) => (i === 0 ? 'not-found' : 'deleted'))
  const res = await runIn([asset({ id: 41 }), asset({ id: 42, filename: 'IMG_0002.HEIC' })], runner)
  assert.equal(res.outcomes[0].cloud, 'missing')
  assert.match(res.outcomes[0].note ?? '', /本来就没有/)
  assert.ok(res.localDeletable.includes(41))
})

test('整批 not-found → 判定为异常，本地全部保留（防「假看不见云端」误删）', async () => {
  const { runner } = fakeRunner(() => 'not-found')
  const res = await runIn([asset({ id: 51 }), asset({ id: 52, filename: 'IMG_0002.HEIC' })], runner)
  assert.ok(res.error, '必须整体报错')
  assert.deepEqual(res.localDeletable, [], '本地一条都不能删')
  assert.equal(res.outcomes[0].cloud, 'failed')
  assert.equal(res.outcomes[1].cloud, 'failed')
})

test('同名多份（ambiguous）→ 本地保留，等用户处理', async () => {
  const { runner } = fakeRunner((i) => (i === 0 ? 'ambiguous' : 'deleted'))
  const res = await runIn([asset({ id: 61 }), asset({ id: 62, filename: 'IMG_0002.HEIC' })], runner)
  assert.equal(res.outcomes[0].cloud, 'ambiguous')
  assert.match(res.outcomes[0].note ?? '', /同名文件/)
  assert.equal(res.localDeletable.includes(61), false, '分不清就不能删本地')
})

test('Apple 拒绝（Could not delete）→ 本地保留（安全底线）', async () => {
  const { runner } = fakeRunner((i) => (i === 0 ? 'failed' : 'deleted'))
  const res = await runIn([asset({ id: 71 }), asset({ id: 72, filename: 'IMG_0002.HEIC' })], runner)
  assert.equal(res.outcomes[0].cloud, 'failed')
  assert.equal(res.localDeletable.includes(71), false, '云端没删成时本地必须保留')
})

test('云端超时 → 结果未知，本地保留并报错', async () => {
  const runner = async (): Promise<CloudDeleteResult> => ({
    exitCode: null,
    lines: [],
    stderrTail: [],
    timedOut: true,
  })
  const res = await runIn([asset({ id: 81 })], runner)
  assert.ok(res.error, '必须报错让用户知道结果未知')
  assert.deepEqual(res.localDeletable, [])
  assert.equal(res.outcomes[0].cloud, 'failed')
})

test('清单被 icloudpd 拒绝（Refusing to run）→ 整体报错，一条都不动', async () => {
  const runner = async (): Promise<CloudDeleteResult> => ({
    exitCode: 1,
    lines: ['ERROR    Delete list has 1001 entries, more than --delete-list-max 1000. Refusing to run'],
    stderrTail: [],
    timedOut: false,
  })
  const res = await runIn([asset({ id: 91 })], runner)
  assert.match(res.error ?? '', /拒绝/)
  assert.deepEqual(res.localDeletable, [])
})

test('没有汇总行（进程崩溃）→ 结论不可信，本地保留', async () => {
  const runner = async (): Promise<CloudDeleteResult> => ({
    exitCode: 1,
    lines: ['Deleted IMG_0001.HEIC in iCloud'],
    stderrTail: ['Traceback (most recent call last)'],
    timedOut: false,
  })
  const res = await runIn([asset({ id: 92 })], runner)
  assert.ok(res.error, '没有 summary 不能当成功')
  assert.deepEqual(res.localDeletable, [])
  assert.equal(res.outcomes[0].cloud, 'failed')
})

test('清单构造被跳过（文件名含制表符）→ 云端不动，本地保留', async () => {
  const { runner, calls } = fakeRunner()
  const res = await runIn([asset({ id: 93, filename: 'bad\tname.HEIC' })], runner)
  assert.equal(calls.length, 0, '不应把非法行交给云端')
  assert.equal(res.outcomes[0].cloud, 'failed')
  assert.equal(res.localDeletable.includes(93), false)
})

test('登录态不满足 → 整体报错、一条都不动，并标记 needAuth', async () => {
  const { runner, calls } = fakeRunner()
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'del-test-'))
  try {
    const res = await removeCloudCopies([asset({ id: 94 })], {
      runner,
      ready: () => ({ ok: false, reason: '该库的 iCloud 链接已过期，请重新登录', needAuth: true }),
      cloudEnv: { account: 'test@example.com', cookieDir: path.join(tmpRoot, 'cookie') },
      tmpRoot,
    })
    assert.equal(calls.length, 0, '不该起云端进程')
    assert.match(res.error ?? '', /过期/)
    assert.equal(res.needAuth, true)
    assert.deepEqual(res.localDeletable, [])
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  }
})

/**
 * cloudReady 的三种拒绝原因（阶段 3.5-A 改成确定性用例）。
 *
 * 旧写法是「有库/无库由环境决定」：`cloudReady()` 读的是**真实的 meta.db**，
 * 于是这条用例在全量测试期间真的打开了用户的库注册表（2026-12-13 实测：meta.db 的
 * v2 迁移时间戳比服务启动早 7 分钟，就是它跑出来的）。测试不许依赖环境，
 * 更不许写用户的库——现在改成临时注册表 + 逐条构造前置状态。
 */
test('cloudReady：无库 / 未链接 / 已过期 / 缺 cookie 四种拒绝原因', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudready-'))
  const original = config.metaDbPath
  closeMetaDb()
  config.metaDbPath = path.join(dir, 'meta.db')
  try {
    // ① 当前作用域内没有关联库（libraryId=null）
    assert.deepEqual(cloudReady(), { ok: false, reason: '当前没有指定照片库', needAuth: false })

    const meta = getMetaDb()
    const cacheDir = path.join(dir, 'cache')
    const cookieDir = path.join(cacheDir, 'cookies')
    fs.mkdirSync(cookieDir, { recursive: true })
    // v5 之后库必须挂在某个人名下：先落用户，再建库
    const now = new Date().toISOString()
    meta.prepare(`INSERT INTO users (id, username, is_super, created_at) VALUES (1, 'u', 1, ?)`).run(now)
    meta
      .prepare(
        `INSERT INTO libraries (id, name, library_root, cache_dir, cookie_dir, account, auth_status, created_at, owner_user_id)
         VALUES (1, '库A', ?, ?, ?, 'a@example.com', 'none', ?, 1)`,
      )
      .run(path.join(dir, 'photos'), cacheDir, cookieDir, now)

    // ②~⑤ 都在库 1 的请求作用域内执行（多库模型下库由显式上下文决定，不再有全局激活库）
    const lib1 = getLibraryById(1)!
    runWithLibrary(libraryPathsOf(lib1), () => {
      // ② 已填账号但还没链接成功
      const notLinked = cloudReady()
      assert.equal(notLinked.ok, false)
      assert.match((notLinked as { reason: string }).reason, /尚未完成 iCloud 链接/)

      // ③ 链接已过期
      meta.prepare(`UPDATE libraries SET auth_status = 'expired'`).run()
      const expired = cloudReady()
      assert.match((expired as { reason: string }).reason, /已过期/)

      // ④ 标记已认证但 cookie 文件不在（换机重装、手动清理都会遇到）
      meta.prepare(`UPDATE libraries SET auth_status = 'authed'`).run()
      const noCookie = cloudReady()
      assert.match((noCookie as { reason: string }).reason, /cookie 文件缺失/)
      assert.equal((noCookie as { needAuth: boolean }).needAuth, true)

      // ⑤ cookie 有了 → 放行
      // 注意：cookieExists 明确排除 `*.session`（那是账号标记，不是主 cookie），所以这里写主文件
      fs.writeFileSync(path.join(cookieDir, 'photos.cookie'), '{}')
      assert.deepEqual(cloudReady(), { ok: true })
    })
  } finally {
    closeMetaDb()
    config.metaDbPath = original
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      // Windows 偶发占用，交给系统清理
    }
  }
})
