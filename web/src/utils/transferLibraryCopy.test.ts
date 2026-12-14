import { describe, expect, it } from 'vitest'
import { transferLibraryCopy } from './transferLibraryCopy'

const base = {
  libraryName: '我的相册',
  fromName: '小陈',
  toName: '管理员',
  toUsername: 'owner',
  photos: 120,
  videos: 8,
  totalBytes: 2.5 * 1024 ** 3,
}

describe('转移库归属文案', () => {
  it('标题点名两个账号，用户能对上号', () => {
    const c = transferLibraryCopy(base)
    expect(c.title).toContain('我的相册')
    expect(c.title).toContain('管理员')
  })

  it('先说「不是删除」，并且真的不出现「删除」这个词', () => {
    const c = transferLibraryCopy(base)
    expect(c.body).toContain('这不是删除')
    // 只允许两处**否定**用法（「这不是删除」「不会移动或删除」），其余位置不许出现
    const rest = c.body.replace('这不是删除', '').replace('一个都不会移动或删除', '')
    expect(rest).not.toContain('删除')
    expect(c.consequence).not.toContain('删除')
  })

  it('三个不动：照片、缩略图缓存、iCloud 登录状态', () => {
    const c = transferLibraryCopy(base)
    expect(c.body).toContain('照片')
    expect(c.body).toContain('缩略图缓存')
    expect(c.body).toContain('iCloud 登录状态')
  })

  it('后果写出「原主看不到」，而不是笼统的「归属会变」', () => {
    const c = transferLibraryCopy(base)
    expect(c.consequence).toContain('小陈')
    expect(c.consequence).toContain('不再有这个库')
  })

  it('后果写出「新主能浏览」，这是转移真正的代价', () => {
    const c = transferLibraryCopy(base)
    expect(c.consequence).toContain('管理员')
    expect(c.consequence).toContain('浏览')
  })

  it('不带数字时句子仍然通顺：退回名词「照片」，不拼出病句', () => {
    const c = transferLibraryCopy({ ...base, photos: 0, videos: 0, totalBytes: 0 })
    expect(c.consequence).toContain('浏览里面的照片。')
    // 「浏览里面的内容数量还没统计出来」是 2026-12-14 真机上读到的病句，不许回来
    expect(c.consequence).not.toContain('还没统计')
    expect(c.consequence).not.toContain('0 张')
    expect(c.consequence).not.toContain('0 个')
  })

  it('只有照片 / 只有视频时不拼接空段', () => {
    expect(transferLibraryCopy({ ...base, videos: 0 }).consequence).toContain('120 张照片')
    expect(transferLibraryCopy({ ...base, videos: 0 }).consequence).not.toContain('视频')
    expect(transferLibraryCopy({ ...base, photos: 0 }).consequence).toContain('8 个视频')
    expect(transferLibraryCopy({ ...base, photos: 0 }).consequence).not.toContain('张照片')
  })

  it('体积按 GB 显示一位小数', () => {
    expect(transferLibraryCopy(base).consequence).toContain('2.5 GB')
  })

  it('不足 1 GB 时按 MB，且至少 1 MB（0.3 MB 不显示成 0 MB）', () => {
    expect(transferLibraryCopy({ ...base, totalBytes: 300 * 1024 }).consequence).toContain('1 MB')
    expect(transferLibraryCopy({ ...base, totalBytes: 12 * 1024 ** 2 }).consequence).toContain('12 MB')
  })

  it('确认按钮带库名，最后一眼看到动的是哪个库', () => {
    expect(transferLibraryCopy(base).confirmText).toContain('我的相册')
  })

  it('接手人的登录账号出现在正文里（同名昵称时才分得清）', () => {
    const c = transferLibraryCopy(base)
    expect(c.body).toContain('owner')
  })
})
