/**
 * 照片墙删除：云端那一半的判定与执行。
 *
 * 设计原则只有一条：**不猜，只读上游的结论**。
 *   icloudpd 的 `--delete-list` 已经实现了全部安全规则（三键匹配、同名多义跳过、
 *   Apple 拒绝记账），并且用日志逐条告诉我们结果。我们不该再自己发明一套匹配或对位。
 *
 * 上游的日志契约（1.37.0 源码 `delete_from_list()` 已核对）：
 *   `Deleted X in iCloud`                —— 成功，**不带行号**
 *   `Not found in iCloud (line N)`       —— 第 N 行云端没有
 *   `Ambiguous, K assets in iCloud match (line N)` —— 第 N 行同名多份，跳过
 *   `Could not delete X (line N)`        —— 第 N 行 Apple 拒绝
 *   `Delete list summary: deleted=… not_found=… failed=… ambiguous=…`（dry-run 首项为 `would_delete`）
 *   dry-run 新增的 `Similar photo(s) for line N, not deleted` 只是提示行，不算失败。
 *
 * 关键点：**只有失败的行带行号，成功的行不带**。所以判定用减法就够了：
 *   没删成的行 = 日志里所有带行号的行
 *   删成的行   = 全部行 − 没删成的行
 * 不需要按文件名对位（同名两份时会错配），也不需要两趟扫描。
 *
 * 为什么实况照片只写一行：
 *   实况的 `_HEVC.MOV` **不是独立资产**，它是同一个 `CPLAsset` 的附属资源
 *   （master record 的 `resOriginalVidComplRes`）。云端没有任何资产的 filename
 *   叫 `XXX_HEVC.MOV`，所以给它补一行必然 `Not found`；而 icloudpd 只要有一行
 *   找不到，就会「怀疑自己定位错了」进而**全库重扫**。实测：单行 15 秒，
 *   多补一行视频变 4 分 43 秒。删掉主图那条 `CPLAsset`，视频会一起进最近删除。
 *
 * 「最近删除」语义：删除进 iCloud「最近删除」，30 天内可恢复，期间**仍占配额**。
 * 所以这个功能不是「省空间」，而是「在电脑前顺手删掉不要的，别让下次同步拉回来」。
 */
import fs from 'node:fs'
import path from 'node:path'
import { libraryPaths } from '../core/libraryRuntime.js'
import { createLogger } from '../core/logger.js'
import { getCurrentLibrary } from '../context.js'
import { cookieExists } from '../icloudpd/auth.js'
import { verifyLocalFile, type LocalVerdict } from '../media/localVerify.js'
import { runCloudDelete } from '../icloudpd/cloudDelete.js'
import { buildDeleteList, parseDeleteLog, type DeleteEntry } from '../icloudpd/deleteList.js'

const log = createLogger('delete')

/** 一条待处理的资产（来自 DB，绝不来自前端） */
export interface RemovalAsset {
  id: number
  filename: string
  /** 相对库根的路径（反斜杠），含 `icloud/` 前缀 */
  filePath: string
  /** 绝对路径（路由按当前库根拼好）。删云端前必须 stat 它，见文件头 P0-1 */
  absPath: string
  /** 实况配对视频的相对路径；非实况为 null（**不进云端清单**，理由见文件头） */
  liveVideo: string | null
  size: number
  /** 索引里的 mtime（ms）；null = 索引没记，只校验存在与大小 */
  mtime: number | null
  dateTaken: string
  source: 'icloud' | 'import'
}

/** 单条资产两半的处理结果 */
export interface RemovalOutcome {
  id: number
  filename: string
  source: 'icloud' | 'import'
  /** deleted=本地已删 | failed=删不掉（保留 DB 行） | skipped=不涉及 */
  local: 'deleted' | 'failed' | 'skipped'
  /**
   * deleted=云端确认删除 | missing=云端本来就没有 | ambiguous=同名多份分不清
   * | failed=删失败或结果不可信 | skipped=不涉及云端
   * | skipped-local-missing=本机副本不可信，**没有向云端发出请求**
   */
  cloud: 'deleted' | 'missing' | 'ambiguous' | 'failed' | 'skipped' | 'skipped-local-missing'
  /** 给人看的原因（云端未删 / 本地未删） */
  note?: string
}

export interface CloudRemovalResult {
  /** 真正交给云端的条数 */
  checked: number
  /** 云端确认删除的条数 */
  cloudDeleted: number
  /**
   * 可以删本地文件的 id。
   *
   * 口径是安全底线：**云端没删成功的，这里绝不能出现**。
   * 否则会留下「本地没了、云端还在」，下次同步又拉回来——比不删更糟。
   */
  localDeletable: number[]
  /** 逐条结果（顺序与请求一致，便于前端按 id 对回） */
  outcomes: RemovalOutcome[]
  /** 整体失败（未登录 / 清单被拒 / 超时 / 结论不完整）：此时一条都没动 */
  error?: string
  /** 需要引导用户重新登录的情况，路由层据此给 409 */
  needAuth?: boolean
}

/** 云端命令需要的库信息（单测可注入，避免依赖真实 meta.db） */
export interface CloudEnv {
  account: string
  cookieDir: string
}

/** 该库是否具备动云端的条件；不满足时返回给人看的原因 */
export function cloudReady(): { ok: true } | { ok: false; reason: string; needAuth: boolean } {
  const lib = getCurrentLibrary()
  if (!lib) return { ok: false, reason: '当前没有指定照片库', needAuth: false }
  if (!lib.account || lib.auth_status !== 'authed') {
    return {
      ok: false,
      reason:
        lib.auth_status === 'expired'
          ? '该库的 iCloud 链接已过期，请重新登录后再删除云端原片'
          : '该库尚未完成 iCloud 链接，请先在设置中心登录',
      needAuth: true,
    }
  }
  if (!cookieExists(lib.cookie_dir)) {
    return { ok: false, reason: 'cookie 文件缺失，请重新登录 iCloud 后再删除云端原片', needAuth: true }
  }
  return { ok: true }
}

/** 清理本次的临时目录（清单 + 空探针目录） */
function cleanupTmp(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true })
  } catch {
    /* 临时目录删不掉不影响主流程 */
  }
}

/** 资产 → 清单条目。一行一资产，`entry.id` 就是资产 id */
function toEntry(a: RemovalAsset): DeleteEntry {
  return { id: a.id, filename: a.filename, size: a.size, dateTaken: a.dateTaken }
}

/** 从当前激活库读云端命令要用的信息；没有库或没绑账号时返回 null */
function readEnvFromActiveLibrary(): CloudEnv | null {
  const lib = getCurrentLibrary()
  if (!lib?.account) return null
  return { account: lib.account, cookieDir: lib.cookie_dir }
}

/**
 * 删云端 + 决定本地能不能删（**一次请求同步做完**）。
 *
 * 为什么不用后台任务 + 轮询：一次删除通常几十项，单个进程十几秒就能返回逐条结果，
 * 用户在弹窗里等一下就好，少一套状态机，也不会出现「关掉页面后不知道删没删」。
 *
 * `assets` 必须是调用方按 id 查出来的全部行（含 import 组）：
 * 这里只碰 source=icloud 的，import 组直接判 skipped 并放进可删列表。
 */
export async function removeCloudCopies(
  assets: RemovalAsset[],
  opts: {
    runner?: typeof runCloudDelete
    /** 登录态判定（单测注入口）：测试环境没有激活库，真实判定会全部在入口被挡住 */
    ready?: typeof cloudReady
    /** 云端命令要用的库信息；默认从当前激活库读 */
    cloudEnv?: CloudEnv
    /** 临时目录根；默认当前库 cacheDir（单测注入临时目录，不写真实缓存） */
    tmpRoot?: string
    /**
     * 本机副本校验（单测注入口）。默认真实 stat。
     * 注入点放在这一层而不是 stat：测试要能指定「第几条不可信」，而不是伪造整个文件系统。
     */
    verify?: (a: RemovalAsset) => LocalVerdict
  } = {},
): Promise<CloudRemovalResult> {
  const run = opts.runner ?? runCloudDelete
  const outcomes: RemovalOutcome[] = assets.map((a) => ({
    id: a.id,
    filename: a.filename,
    source: a.source,
    // import 组：云端本来就没有这一份，本地照常删（路由层会按实际 unlink 结果回填）
    local: a.source === 'import' ? 'deleted' : 'skipped',
    cloud: 'skipped',
  }))
  const outcomeOf = new Map(outcomes.map((o) => [o.id, o]))

  /**
   * 本地能删的 id。
   *
   * **import 组一开始就放进来**：它们云端本来就没有，不该等云端结果。
   * 早期写成「有云端组就清空成 []」是个真 bug——混合选区时导入目录那几张会被
   * 悄悄漏掉不删，前端报「已删除 N 项」比实际少。
   */
  const localDeletable: number[] = assets.filter((a) => a.source === 'import').map((a) => a.id)

  /** 把一批 id 全部判成云端失败（本地保留） */
  const failAll = (ids: number[], note: string): void => {
    for (const id of ids) {
      const o = outcomeOf.get(id)
      if (!o) continue
      o.cloud = 'failed'
      o.note = note
      const at = localDeletable.indexOf(id)
      if (at >= 0) localDeletable.splice(at, 1)
    }
  }

  const cloudAssets = assets.filter((a) => a.source === 'icloud')
  if (cloudAssets.length === 0) {
    return { checked: 0, cloudDeleted: 0, localDeletable, outcomes }
  }

  /**
   * 登录态先于逐项校验。
   *
   * 链接过期时用户要做的是「去重新登录」；这时若先把每一条标成「本机副本不可信」，
   * 提示会把真正的原因盖掉。
   */
  const ready = (opts.ready ?? cloudReady)()
  if (!ready.ok) {
    // 一条都没动：整体报错，由前端提示「先登录」。此时返回可删列表没有意义
    return {
      checked: 0,
      cloudDeleted: 0,
      localDeletable: [],
      outcomes,
      error: ready.reason,
      needAuth: ready.needAuth,
    }
  }

  const env = opts.cloudEnv ?? readEnvFromActiveLibrary()
  if (!env) {
    return { checked: 0, cloudDeleted: 0, localDeletable: [], outcomes, error: '当前没有激活的照片库' }
  }

  /**
   * 云端组：只有这些才可能进清单。
   *
   * **造清单之前先确认本机那份真的在**（P0-1）。这是整条链路唯一的准入条件：
   * 照片盘没挂载时，DB 行与缩略图都还在，界面看不出异常，云端删掉就两端都没了。
   * 不合格的条目直接判 `skipped-local-missing`——**一个字节都不发给云端**，
   * 本地文件与 DB 行全部保留（路由按 localDeletable 决定 unlink，不含它们）。
   */
  const verify =
    opts.verify ??
    ((a: RemovalAsset) => verifyLocalFile({ absPath: a.absPath, size: a.size, mtime: a.mtime }))
  const cloudGroup: RemovalAsset[] = []
  for (const a of cloudAssets) {
    const v = verify(a)
    if (v.ok) {
      cloudGroup.push(a)
      continue
    }
    const o = outcomeOf.get(a.id)
    if (o) {
      o.cloud = 'skipped-local-missing'
      o.note = `${v.reason}（云端原片未删除）`
    }
  }

  if (cloudGroup.length === 0) {
    // 一条都不可信（典型是照片盘没挂载）：不是整体失败，逐条原因已经写在 outcomes 里，
    // 前端按「本机副本不可信」展示，比一个笼统的 502 有用。
    return { checked: 0, cloudDeleted: 0, localDeletable, outcomes }
  }

  const runId = `delete-${Date.now()}`
  const tmp = path.join(opts.tmpRoot ?? libraryPaths().cacheDir, 'delete-tmp', runId)
  const emptyDir = path.join(tmp, 'empty')
  const listPath = path.join(tmp, 'delete-list.txt')

  try {
    fs.mkdirSync(emptyDir, { recursive: true })

    // —— ① 构造清单：一行一资产 ——
    // 文件名/大小/日期任一不合法就不进清单（不猜、不转义），该条本地也保留
    const built = buildDeleteList(cloudGroup.map(toEntry))
    for (const skip of built.skipped) {
      const o = outcomeOf.get(skip.id)
      if (o) {
        o.cloud = 'failed'
        o.note = `${skip.reason}（本地已保留，请手工处理）`
      }
    }
    if (built.ids.length === 0) {
      return { checked: 0, cloudDeleted: 0, localDeletable, outcomes }
    }

    fs.writeFileSync(listPath, built.text, 'utf8')

    // —— ② 真删：清单与行号一一对应，不再预检 ——
    // 预检算的是和真删同一套东西，却没有判定价值（真删会重算一遍），
    // 两次全库扫描把十几秒变成几分钟。上游的逐条日志本来就是最终依据。
    const startedAt = Date.now()
    const res = await run({
      account: env.account,
      directory: emptyDir,
      cookieDir: env.cookieDir,
      listPath,
      max: built.ids.length,
      dryRun: false,
    })
    const durationSeconds = ((Date.now() - startedAt) / 1000).toFixed(1)
    const parsed = parseDeleteLog(res.lines)
    if (res.timedOut) {
      log.warn(`[delete] 云端删除 icloudpd 超时：耗时 ${durationSeconds} 秒，清单 ${built.ids.length} 条`)
    } else if (parsed.summary) {
      const problems = [...parsed.byLine.entries()]
        .slice(0, 5)
        .map(([line, bad]) => {
          const id = built.ids[line - 1]
          const outcome = id !== undefined ? outcomeOf.get(id) : undefined
          return `${outcome?.filename ?? `第 ${line} 条`}(${bad.kind})`
        })
        .join('、')
      const s = parsed.summary
      log.info(
        `[delete] 云端删除 icloudpd 完成：耗时 ${durationSeconds} 秒，清单 ${built.ids.length} 条，` +
          `deleted=${s.deleted} not_found=${s.notFound} failed=${s.failed} ambiguous=${s.ambiguous}` +
          (problems ? `，未成功/未匹配条目：${problems}` : ''),
      )
    } else {
      log.warn(
        `[delete] 云端删除 icloudpd 未返回汇总行：耗时 ${durationSeconds} 秒，` +
          `退出码 ${res.exitCode ?? 'null'}，清单 ${built.ids.length} 条`,
      )
    }

    if (res.timedOut) {
      // 超时 = 结果未知。此时**不能**删本地：云端可能删了一部分
      failAll(built.ids, '云端操作超时，结果未知（本地文件已保留）')
      return {
        checked: built.ids.length,
        cloudDeleted: 0,
        localDeletable,
        outcomes,
        error: '云端删除超时，结果未知；本地文件已保留，请到 iCloud「最近删除」核对后重试',
      }
    }

    const logText = [...res.lines, ...res.stderrTail].join('\n')
    if (/Refusing to run/i.test(logText)) {
      // 清单条数超过 --delete-list-max：icloudpd 直接拒绝，一条都没删
      failAll(built.ids, '清单条数超过 icloudpd 上限，云端未执行删除（本地已保留）')
      const tail = res.stderrTail.slice(-2).join(' ').slice(0, 200) || '清单条数超限'
      return {
        checked: built.ids.length,
        cloudDeleted: 0,
        localDeletable,
        outcomes,
        error: `云端拒绝了这份删除清单：${tail}`,
      }
    }

    if (!parsed.summary) {
      // 没有汇总行 = 进程异常中断（崩溃 / 被打断），逐条结论不可信
      failAll(built.ids, '云端没有返回可核对的结论（本地已保留）')
      const tail = res.stderrTail.slice(-2).join(' ').slice(0, 200)
      return {
        checked: built.ids.length,
        cloudDeleted: 0,
        localDeletable,
        outcomes,
        error: tail ? `云端删除没有正常结束：${tail}` : '云端删除没有正常结束，本地文件已保留',
      }
    }

    // —— ③ 判定：成功 = 全部行 − 带行号的失败行 ——
    let cloudDeleted = 0
    let notFound = 0
    built.ids.forEach((id, index) => {
      const o = outcomeOf.get(id)
      if (!o) return
      const bad = parsed.byLine.get(index + 1)
      if (!bad) {
        // 上游对每一条 entry 都会给出结论；没出现在失败行里 = 已删除
        o.cloud = 'deleted'
        cloudDeleted++
        if (!localDeletable.includes(id)) localDeletable.push(id)
        return
      }
      if (bad.kind === 'not-found') {
        o.cloud = 'missing'
        o.note = '云端本来就没有这一份'
        notFound++
        if (!localDeletable.includes(id)) localDeletable.push(id)
        return
      }
      if (bad.kind === 'ambiguous') {
        o.cloud = 'ambiguous'
        o.note = `云端有 ${bad.candidates ?? '多'} 个同名文件，无法确定删哪个（本地已保留）`
        return
      }
      o.cloud = 'failed'
      o.note = `${bad.message ?? '云端拒绝删除'}（本地已保留）`
    })

    /**
     * 整批「云端都没有」的兜底。
     *
     * 真实场景里「用户勾的每一张云端都不存在」概率极低，更可能是账号或照片库层面
     * 看不到云端（换了 zone、索引重建中等）。此时按「missing → 删本地」走会误删，
     * 而且下次同步一登录照片全回来。所以整批 not-found 一律判为异常、本地全部保留。
     *
     * 注意这与「单张 not-found」不同：单张是可信的结论（云端确实没这份），照常删本地。
     */
    if (notFound > 0 && notFound === built.ids.length) {
      failAll(built.ids, '云端没有找到这批中的任何一项（可能账号或照片库暂时不可见），本地已保留')
      return {
        checked: built.ids.length,
        cloudDeleted: 0,
        localDeletable,
        outcomes,
        error:
          '云端没有找到这批中的任何一项，为避免误删，本地文件已全部保留。' +
          '如果确认这些照片云端确实已删除，可以改为「只删除本机」。',
      }
    }

    return { checked: built.ids.length, cloudDeleted, localDeletable, outcomes }
  } finally {
    cleanupTmp(tmp)
  }
}
