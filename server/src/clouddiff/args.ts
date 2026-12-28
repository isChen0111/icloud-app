/**
 * 云端对齐检查：icloudpd 参数构造（白名单）
 *
 * 这是整个功能的安全边界之一：**只允许构造「只读」命令**。
 * 为什么不用对象展开去拼参数：白名单是一份可以被单测钉死的清单，
 * 任何新增参数都必须先改这里、同时改测试，想偷偷塞一个 `--delete-list` 会直接红。
 *
 * 关键参数说明（已在 icloudpd 1.37.0 --help 与源码核对）：
 *   --only-print-filenames  GLOBAL 选项：只打印「将要下载」的完整目标路径，
 *                           不下载、不删除；**已存在的文件不打印**。
 *                           注意 1.37.0 在该模式下会禁用 logger 并跳过「列表数量
 *                           一致性」检查，云端清单可信度兜底见 integrity.ts。
 *   --directory             指向一个空的探针目录（见 inventory.ts），否则本地已有的
 *                           文件全被跳过，拿不到全量清单。
 */

export interface InventoryArgsInput {
  /** 库绑定的 iCloud 账号（auth_status 已确认 authed） */
  account: string
  /** 空的探针目录（绝对路径） */
  probeDir: string
  /** 该库的 cookie 目录（与同步/认证共用） */
  cookieDir: string
}

/**
 * 构造清单命令的参数数组。
 *
 * 刻意不传 `--recent` / `--until-found`：
 *   - `--recent` 会把清单截成「最近 N 张」，对比结果必然把其余全部误判为「云端已删」；
 *   - `--until-found` 是增量下载语义，与全量清单冲突。
 */
export function buildInventoryArgs(input: InventoryArgsInput): string[] {
  return [
    '--username',
    input.account,
    '--directory',
    input.probeDir,
    '--domain',
    'cn',
    '--cookie-directory',
    input.cookieDir,
    '--only-print-filenames',
  ]
}

/**
 * 禁止出现在本功能命令行里的参数（前缀匹配）。
 *
 * 单测会拿 buildInventoryArgs 的结果逐条比对；将来谁想「顺手加一个」删除类参数，
 * 测试先挂。正则只列本项目真正可能误用的几类，不做通用黑名单。
 */
export const FORBIDDEN_ARG_PATTERNS: RegExp[] = [
  /^--delete/, // --delete-list / --delete-after-download / --delete-list-max ...
  /^--auto-delete$/,
  /^--keep-icloud-recent-days$/,
  /^--screenshot-directory$/,
  /^--video-directory$/,
  /^--set-exif-datetime$/, // 只读清单不需要，且它会写本地文件
]

/** 返回命令行里命中的禁止参数（空数组 = 安全） */
export function findForbiddenArgs(args: string[]): string[] {
  return args.filter((arg) => FORBIDDEN_ARG_PATTERNS.some((re) => re.test(arg)))
}
