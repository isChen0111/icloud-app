/**
 * 删账号弹窗文案：把「库会转走、照片不动」说清楚
 *
 * 守的是一件很具体的事：**删账号最容易被误解成「连库一起删」**。
 * 事实正相反——库只是换了个归属人，磁盘上一个字节都不动。
 * 这句话说漏了，用户要么不敢删，要么以为照片也没了。
 */
import { describe, expect, it } from 'vitest'
import { deleteAccountCopy } from './deleteAccountCopy'

const base = {
  displayName: '成员',
  username: 'ischen',
  libraryCount: 0,
  totalBytes: 0,
  online: false,
}

describe('删账号文案 / 名下无库', () => {
  it('无库时不谈库的去向（没有东西可转）', () => {
    const copy = deleteAccountCopy(base)
    expect(copy.libraryNote).toBeNull()
    expect(copy.libraryNames).toEqual([])
    // 关键：不许出现「转给你」这类只对有库情形成立的措辞
    expect(copy.body).not.toContain('转给你')
    expect(copy.confirmText).not.toContain('转走')
  })

  it('无库时明确说「不会动到照片」，消掉「删账号=删库」的误解', () => {
    const copy = deleteAccountCopy(base)
    expect(copy.body).toContain('没有照片库')
    expect(copy.body).toContain('不会动到任何照片')
  })

  it('标题带名字，确认按钮只说「删除账号」', () => {
    const copy = deleteAccountCopy(base)
    expect(copy.title).toContain('成员')
    expect(copy.confirmText).toBe('删除账号')
  })
})

describe('删账号文案 / 名下有库', () => {
  const withLibs = { ...base, libraryCount: 3, totalBytes: 5 * 1024 ** 3 }

  it('先说库安全，且必须出现「原样保留」「不会移动或删除」', () => {
    const copy = deleteAccountCopy(withLibs, ['家庭照片', '旅行', '截图'])
    expect(copy.libraryNote).toContain('原样保留')
    expect(copy.libraryNote).toContain('不会移动或删除')
  })

  it('标题的重心是「库会转给你」，不是「删除」', () => {
    const copy = deleteAccountCopy(withLibs, ['家庭照片'])
    expect(copy.title).toContain('转给你')
    expect(copy.title).toContain('成员')
  })

  it('按钮带库数，最后一次点击也看得见会动到什么', () => {
    const copy = deleteAccountCopy(withLibs, ['a', 'b', 'c'])
    expect(copy.confirmText).toContain('3 个库')
    expect(copy.confirmText).toContain('删除账号')
  })

  it('列出具名库名（不是只说「有 3 个库」）', () => {
    const copy = deleteAccountCopy(withLibs, ['家庭照片', '旅行', '截图'])
    expect(copy.libraryNames).toEqual(['家庭照片', '旅行', '截图'])
    expect(copy.libraryNote).toContain('3 个照片库')
  })

  it('给得出体积就写进去；算不出来（0）时不留一句「合计 」', () => {
    expect(deleteAccountCopy(withLibs, ['a']).libraryNote).toContain('GB')
    const noSize = deleteAccountCopy({ ...withLibs, totalBytes: 0 }, ['a'])
    expect(noSize.libraryNote).not.toContain('合计')
  })
})

describe('删账号文案 / 在线的人', () => {
  it('在线时补一句「会被立刻踢下线」（这是唯一会打断别人的动作）', () => {
    const copy = deleteAccountCopy({ ...base, online: true })
    expect(copy.onlineNote).toContain('踢下线')
  })

  it('不在线时这句不出现（不要凭空吓人）', () => {
    expect(deleteAccountCopy(base).onlineNote).toBeNull()
  })
})
