/**
 * 转移库归属弹窗的文案（S6，2026-12-14）
 *
 * 抽成纯函数而不是写在模板里的三元，理由与 `deleteDialogCopy.ts` /
 * `deleteAccountCopy.ts` 相同：弹窗是用户做决定的**唯一依据**。
 *
 * 这一条特别容易误解，因为它和「删库」出现在同一个管理页、按钮长得也像：
 *
 *   | 动作 | 磁盘 | 归属 | 能不能回退 |
 *   |---|---|---|---|
 *   | 删库 | 删缓存（勾选时连照片） | 记录消失 | 不能 |
 *   | 转移 | **一个字节都不动** | 换成另一个人 | 再转回来即可 |
 *
 * 所以文案必须同时说三件事，缺一件就会被理解成另一个动作：
 *   ① 不删任何东西（照片、缩略图、iCloud 登录都原地不动）；
 *   ② 归属换了：原主看不到，新主看得到——写清「谁」而不是「另一个账号」；
 *   ③ 新主接手后能**浏览里面的照片**。这是转移真正的后果，也是最该被看见的一句：
 *      把库转给谁，等于把相册的浏览权给了谁。
 *
 * 单测在 `transferLibraryCopy.test.ts`，其中一类断言是**不许出现「删除」字样**，
 * 避免文案里混进另一个动作的动词。
 */

export interface TransferLibraryInput {
  /** 要转移的库名 */
  libraryName: string
  /** 现在的归属人（显示名，昵称优先） */
  fromName: string
  /** 接手人（显示名，昵称优先） */
  toName: string
  /** 接手人的登录账号（「给谁」要有对得上号的凭据） */
  toUsername: string
  photos: number
  videos: number
  /** 库占用（字节）；0 表示算不出来 */
  totalBytes: number
}

export interface TransferLibraryCopy {
  title: string
  /** 主说明：先讲「不删东西」，再讲归属换人 */
  body: string
  /** 后果说明：原主看不到 / 新主能浏览 */
  consequence: string
  /** 确认按钮文案（带库名，最后一眼睛看到动的是哪个库） */
  confirmText: string
}

/** 字节 → GB / MB。与顶栏、删库文案同口径，不引入 TB（家用库到不了） */
function sizeText(bytes: number): string {
  if (!bytes || bytes <= 0) return ''
  const gb = bytes / 1024 ** 3
  if (gb >= 1) return `${gb.toFixed(1)} GB`
  return `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`
}

/**
 * 里面的内容：有数字就报数字，没有就只说「照片」。
 *
 * 不能在这里返回「内容数量还没统计出来」——那句要嵌进「并浏览里面的 ___」，
 * 拼出来会变成「浏览里面的内容数量还没统计出来」（2026-12-14 真机上读到的病句）。
 * 拿不到数字时退回名词，让句子在任何状态下都通顺。
 */
function contentText(photos: number, videos: number, totalBytes: number): string {
  const parts: string[] = []
  if (photos > 0) parts.push(`${photos} 张照片`)
  if (videos > 0) parts.push(`${videos} 个视频`)
  if (parts.length === 0) return '照片'
  const size = sizeText(totalBytes)
  return size ? `${parts.join(' · ')}，约 ${size}` : parts.join(' · ')
}

export function transferLibraryCopy(input: TransferLibraryInput): TransferLibraryCopy {
  const content = contentText(input.photos, input.videos, input.totalBytes)

  return {
    title: `把「${input.libraryName}」转到「${input.toName}」名下？`,
    body:
      `这不是删除：照片、缩略图缓存、iCloud 登录状态都留在原处，` +
      `磁盘上的文件一个都不会移动或删除，只是归属人从「${input.fromName}」变成` +
      `「${input.toName}」（登录账号 ${input.toUsername}）。`,
    consequence:
      `转移之后，「${input.fromName}」的库列表里不再有这个库；` +
      `「${input.toName}」登录后就能在自己的列表里看到它，并浏览里面的${content}。` +
      `转错人了就再转回来，内容不会因此变化。`,
    confirmText: `转移「${input.libraryName}」`,
  }
}
