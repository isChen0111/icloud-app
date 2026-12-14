/**
 * 删除账号弹窗的文案（S4，2026-12-14）
 *
 * 抽成纯函数而不是写在模板里的嵌套三元，理由与 `deleteDialogCopy.ts` 完全相同：
 * 这是用户做决定的**唯一依据**，而这里的分支比删库还多一层——「名下有库」时
 * 除了「删不删」还要回答「库怎么办」。
 *
 * 三条分支，措辞刻意各不相同：
 *
 *   | 情形 | 重心 |
 *   |---|---|
 *   | 名下无库 | 只说账号不见，不凭空谈库 |
 *   | 有库（会转走） | 先说库安全，再说是哪个账号要走 |
 *   | 在线的账号 | 追加一句「他现在在线，会被立刻踢下线」 |
 *
 * 为什么「库安全」这句必须出现：删账号最容易被误解成「连库一起删」。
 * 事实正相反——库只是换了个归属人，照片一个字节都不动。不说清这一点，
 * 用户会因为这个误解而不敢删，或者（更糟）以为删了也没关系。
 *
 * 单测在 `deleteAccountCopy.test.ts`，其中一类断言是**两段文案不能互相污染**：
 * 「无库」那句不许出现「转给你」，因为那时没有任何东西可转。
 */

export interface DeleteAccountInput {
  /** 显示用的名字：昵称优先，没有就登录账号 */
  displayName: string
  /** 登录账号（弹窗里要给人对得上号的凭据） */
  username: string
  /** 名下库数 */
  libraryCount: number
  /** 名下库的文件占用合计（字节）；0 表示算不出来（老库没有 file_size 列） */
  totalBytes: number
  /** 现在有没有人在用这个账号 */
  online: boolean
}

export interface DeleteAccountCopy {
  title: string
  /** 主说明（弹窗正文第一段） */
  body: string
  /** 库的去向（仅有库时给；无库时为 null，模板里不渲染这一段） */
  libraryNote: string | null
  /** 会转走的库名清单（给弹窗列出来，避免「有 3 个库」这种不见具体东西的文案） */
  libraryNames: string[]
  /** 额外的风险提示：在线时会被踢下线 */
  onlineNote: string | null
  /** 确认按钮文案（带数字，让人最后一眼看到会动到什么） */
  confirmText: string
}

/** 字节 → GB / MB。刻意与顶栏同口径，不引入 TB（家用库到不了） */
function sizeText(bytes: number): string {
  if (!bytes || bytes <= 0) return ''
  const gb = bytes / 1024 ** 3
  if (gb >= 1) return `${gb.toFixed(1)} GB`
  return `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`
}

/**
 * @param libraryNames 名下库名（有库时传，顺序即展示顺序）
 */
export function deleteAccountCopy(input: DeleteAccountInput, libraryNames: string[] = []): DeleteAccountCopy {
  const name = input.displayName || input.username
  const hasLibs = input.libraryCount > 0
  const size = sizeText(input.totalBytes)

  const onlineNote = input.online ? '这个账号现在有人在线（可能正在看照片），删除会让他立刻被踢下线。' : null

  if (!hasLibs) {
    return {
      title: `删除账号「${name}」？`,
      body:
        `登录账号 ${input.username} 会被永久删除，之后无法再用它登录。` +
        `这个账号名下没有照片库，所以不会动到任何照片。`,
      libraryNote: null,
      libraryNames: [],
      onlineNote,
      confirmText: '删除账号',
    }
  }

  // 有库：先把「库会怎样」说在最前面。用户此刻最怕的是「照片会不会没」。
  const sizePart = size ? `（合计 ${size}）` : ''
  return {
    title: `库会转给你，然后删掉账号「${name}」`,
    body: `登录账号 ${input.username} 会被永久删除，之后无法再用它登录。`,
    libraryNote:
      `名下 ${input.libraryCount} 个照片库${sizePart}会转到你的账号下，` +
      `照片、缩略图、iCloud 登录状态都原样保留——这一步只是换了个归属人，` +
      `磁盘上的文件一个都不会移动或删除。转过来之后，它们会出现在你自己的库列表里。`,
    libraryNames,
    onlineNote,
    confirmText: `转走 ${input.libraryCount} 个库并删除账号`,
  }
}
