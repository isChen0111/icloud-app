/**
 * icloudpd 云端删除适配：删除命令的参数构造（**白名单**）
 *
 * 这是本项目唯一会写云端的命令行。与 clouddiff/args.ts 的关系是「互相隔离」：
 *   对齐检查那边禁止一切 `--delete*`，这边只允许「带清单的定点删除」，
 *   两份白名单不共享、不互相 import —— 任何一侧放宽都不会悄悄影响另一侧。
 *
 * 关键参数（已在 icloudpd 1.37.0 --help 与上游测试源码核对）：
 *   --delete-list       清单文件：每行 `FILENAME<TAB>SIZE<TAB>DATE`，三键同时命中且唯一才删
 *                       （1.37.0 新增可选 `--delete-list-allow-undated`，本功能不启用，日期仍必填）
 *   --delete-list-max   默认上限 50；超过上限会拒绝运行并退出 1，必须显式给且不小于清单条数
 *   --dry-run           只打印 `[DRY RUN] Would delete …`，不改动云端
 *   --directory         删除流程不下载任何东西；指向空探针目录即可，避免触碰库目录
 *
 * 刻意**不传**的参数：
 *   --auto-delete（清空「最近删除」）：会连带永久清掉用户其它设备删除的内容，
 *     本功能只做删除并提示用户自行去 iCloud 处理，绝不代劳。
 *   --delete-after-download / --keep-icloud-recent-days：语义是「下载后删」，与本地搬迁流程冲突。
 */

export interface DeleteArgsInput {
  /** 库绑定的 iCloud 账号 */
  account: string
  /** 空探针目录（绝对路径）：删除流程不写任何文件，这里只是满足 icloudpd 的参数要求 */
  directory: string
  /** 该库的 cookie 目录 */
  cookieDir: string
  /** delete-list 绝对路径 */
  listPath: string
  /** 清单条数上限（必须 >= 清单实际行数，否则超出部分被静默跳过） */
  max: number
  dryRun: boolean
}

/** 允许出现在命令行里的参数（含需要带值的） */
export const ALLOWED_DELETE_FLAGS = new Set([
  '--username',
  '--directory',
  '--domain',
  '--cookie-directory',
  '--delete-list',
  '--delete-list-max',
  '--dry-run',
])

/** 明确禁止的参数（即使将来有人「顺手加一个」也要在这里挡下） */
export const FORBIDDEN_DELETE_FLAGS = new Set([
  '--auto-delete',
  '--delete-after-download',
  '--keep-icloud-recent-days',
  '--only-print-filenames',
  '--until-found',
  '--recent',
  '--album',
])

export function buildDeleteArgs(input: DeleteArgsInput): string[] {
  const args = [
    '--username',
    input.account,
    '--directory',
    input.directory,
    '--domain',
    'cn',
    '--cookie-directory',
    input.cookieDir,
    '--delete-list',
    input.listPath,
    '--delete-list-max',
    String(input.max),
  ]
  if (input.dryRun) args.push('--dry-run')
  return args
}

/**
 * 校验参数数组里没有白名单之外的东西。
 *
 * 只认「以 -- 开头」的 token，值（账号、路径、数字）一律跳过 ——
 * 路径里出现 `--` 的概率极低，但为了不让校验误伤，这里按「上一个 token 是否需要值」推进，
 * 而不是简单遍历所有 token。
 */
export function assertSafeDeleteArgs(args: string[]): void {
  const needsValue = new Set([
    '--username',
    '--directory',
    '--domain',
    '--cookie-directory',
    '--delete-list',
    '--delete-list-max',
  ])
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (!arg.startsWith('--')) continue
    if (FORBIDDEN_DELETE_FLAGS.has(arg)) {
      throw new Error(`禁止的 icloudpd 参数：${arg}`)
    }
    if (!ALLOWED_DELETE_FLAGS.has(arg)) {
      throw new Error(`未在白名单内的 icloudpd 参数：${arg}`)
    }
    if (needsValue.has(arg)) i++ // 跳过它的取值
  }
}

/** 返回命中的禁止参数（空数组 = 安全）。供单测直接断言。 */
export function findForbiddenDeleteArgs(args: string[]): string[] {
  return args.filter((arg) => FORBIDDEN_DELETE_FLAGS.has(arg))
}
