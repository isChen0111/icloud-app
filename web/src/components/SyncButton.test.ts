import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import SyncButton from './SyncButton.vue'

type SyncButtonProps = {
  busy: boolean
  finalizing?: boolean
  picked?: 'full' | 'inc' | null
  disabled?: boolean
  locked?: boolean
  lockedHint?: string
  resume?: boolean
}

function mountButton(props: SyncButtonProps) {
  return mount(SyncButton, { props })
}

describe('SyncButton：同步中断后的「继续拉取」', () => {
  it('resume=true 显示「继续拉取」主按钮，不把全量/增量抛给用户', async () => {
    const w = mountButton({ busy: false, resume: true })
    const primary = w.get('button.resume')
    expect(primary.text()).toBe('继续拉取')
    expect(w.text()).not.toContain('全量拉取')
    expect(w.text()).not.toContain('增量同步')

    await primary.trigger('click')
    expect(w.emitted('resume')).toHaveLength(1)
  })

  it('resume 时旁边的同步方式菜单仍可用', async () => {
    const w = mountButton({ busy: false, resume: true })
    const toggle = w.get('button.resume-menu-toggle')
    expect(toggle.attributes('aria-label')).toBe('其他同步方式')
    await toggle.trigger('click')

    const items = w.findAll('.sync-menu button')
    expect(items.map((i) => i.text())).toEqual(['全量拉取', '增量同步'])
    await items[1].trigger('click')
    expect(w.emitted('pick')).toEqual([['inc']])
  })

  it('locked 时优先锁定，不显示继续拉取', () => {
    const w = mountButton({ busy: false, resume: true, locked: true })
    expect(w.find('button.resume').exists()).toBe(false)
    expect(w.text()).toContain('iCloud 同步')
  })

  it('空闲且无中断时不显示继续拉取', () => {
    const w = mountButton({ busy: false })
    expect(w.find('button.resume').exists()).toBe(false)
    expect(w.text()).toContain('iCloud 同步')
  })

  it('busy 优先显示取消按钮', () => {
    const w = mountButton({ busy: true, resume: true })
    expect(w.find('button.cancel').exists()).toBe(true)
    expect(w.find('button.resume').exists()).toBe(false)
  })
})
