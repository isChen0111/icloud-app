/**
 * 删除确认弹窗（第一个真正挂载 `.vue` 的前端测试）
 *
 * 为什么从这一个开始：它守的是**不可逆操作**。今天之前的 127 项前端测试全在工具
 * 函数与 store 上——也就是说「不勾选时确认按钮必须是灰的」这件事，一直没有任何
 * 东西替我们守着，只能靠每次人工点。
 *
 * 只断言两件事：**会不会误操作**（按钮能不能点、点下去传什么）与**话有没有说清**
 * （条数、代价、备份提醒）。不断言颜色、间距、DOM 结构——那种测试改一次样式就全红，
 * 最后只会被人加 `skip`。
 *
 * `ModalShell` 用桩件替掉：它负责 Teleport、层级、Esc 关闭，属于外壳；这里要测的是
 * 弹窗自己的判断，把外壳换成一个透明 div，失败时也不必去猜是不是挂载环境的问题。
 */
import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import DeleteConfirm from './DeleteConfirm.vue'

const stubs = { ModalShell: { template: '<div><slot /></div>' } }

/** 只列组件真正声明的 props：`vue-tsc -b` 也检查测试文件，`Record<string, unknown>` 会被判缺必填项 */
type ConfirmProps = { count: number; cloudCount?: number; totalBytes?: number; cloudBytes?: number }

function mountConfirm(props: ConfirmProps) {
  return mount(DeleteConfirm, { props, global: { stubs } })
}

describe('只有本地删除：一句话 + 两个按钮', () => {
  it('说清条数、不可恢复，并提醒唯一副本要先备份', () => {
    const w = mountConfirm({ count: 3 })
    const text = w.text()
    expect(text).toContain('确定删除选中的 3 个项目？')
    expect(text).toContain('永久删除')
    expect(text).toContain('无法恢复')
    // 这一句是 2026-12-15 补的：没有强制勾选，只靠这句话提醒
    expect(text).toContain('唯一的副本')
    // 纯本地不该出现云端相关的任何字样，否则用户会以为云端也删了
    expect(text).not.toContain('iCloud')
    expect(text).not.toContain('云端')
  })

  it('不勾任何东西也能直接确认（本地删除不做二次勾选）', async () => {
    const w = mountConfirm({ count: 3 })
    expect(w.find('input[type="checkbox"]').exists()).toBe(false)

    const confirm = w.get('button.danger')
    expect(confirm.attributes('disabled')).toBeUndefined()
    await confirm.trigger('click')
    // 明确传 false：调用方据此只删本地，不会顺手删云端
    expect(w.emitted('confirm')).toEqual([[false]])
  })

  it('取消走 cancel 事件，不发 confirm', async () => {
    const w = mountConfirm({ count: 3 })
    await w.get('button.cancel').trigger('click')
    expect(w.emitted('cancel')).toHaveLength(1)
    expect(w.emitted('confirm')).toBeUndefined()
  })
})

describe('含云端原片：必须勾一下才能确认', () => {
  it('没勾时确认按钮是禁用的，且两行数字分开写', async () => {
    const w = mountConfirm({ count: 5, cloudCount: 2 })
    const text = w.text()
    expect(text).toContain('其中 2 项会同时从 iCloud 云端删除')
    expect(text).toContain('本机文件')
    expect(text).toContain('iCloud 云端原片')

    const confirm = w.get('button.danger')
    expect(confirm.attributes('disabled')).toBeDefined()
    await confirm.trigger('click')
    expect(w.emitted('confirm')).toBeUndefined()
  })

  it('勾上之后才能确认，且传 true（告诉调用方要连云端一起删）', async () => {
    const w = mountConfirm({ count: 5, cloudCount: 2 })
    const box = w.get('input[type="checkbox"]')
    await box.setValue(true)

    const confirm = w.get('button.danger')
    expect(confirm.attributes('disabled')).toBeUndefined()
    await confirm.trigger('click')
    expect(w.emitted('confirm')).toEqual([[true]])
  })

  it('代价不同等要说明白：本机不可恢复，云端进「最近删除」且仍占配额', () => {
    const w = mountConfirm({ count: 5, cloudCount: 2 })
    const text = w.text()
    expect(text).toContain('无法恢复')
    expect(text).toContain('最近删除')
    // 「立即释放空间」是假的：还得用户自己去清空最近删除
    expect(text).toContain('清空最近删除')
    expect(text).not.toContain('立即释放')
  })
})

describe('体积只作补充信息', () => {
  it('纯本地：给了字节数就括注在句子里（删除前该知道自己要删多少）', () => {
    const withBytes = mountConfirm({ count: 2, totalBytes: 1610612736 })
    expect(withBytes.text()).toContain('（共 1.5 GB）')

    const withoutBytes = mountConfirm({ count: 2 })
    expect(withoutBytes.text()).not.toContain('GB')
    // 没给体积时不能留一对空括号
    expect(withoutBytes.text()).not.toContain('（共')
  })

  it('含云端：体积显示在「本机文件」那一行后面', () => {
    const withBytes = mountConfirm({ count: 2, cloudCount: 1, totalBytes: 1610612736 })
    expect(withBytes.text()).toContain('1.5 GB')

    const withoutBytes = mountConfirm({ count: 2, cloudCount: 1 })
    expect(withoutBytes.text()).not.toContain('GB')
  })
})
