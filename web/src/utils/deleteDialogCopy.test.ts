/**
 * 删库弹窗文案：按来源分开说，不能有一句笼统的「云端不受影响」
 *
 * 这组用例守的是一件很具体的事：**用户勾上「删除照片根」时，看到的必须是他真实面对的风险。**
 * 老的文案对导入库说了假话（「云端 iCloud 原片永不删除」），而这句假话的代价是
 * 用户以为云端还有备份，删掉了本机唯一一份。
 */
import { describe, expect, it } from 'vitest'
import { deleteDialogCopy } from './deleteDialogCopy'

const noAssets = { photos: 0, videos: 0 }
const idle = { removePhotos: false, armed: false, deleting: false }
const checked = { removePhotos: true, armed: false, deleting: false }
const armed = { removePhotos: true, armed: true, deleting: false }

describe('删库弹窗文案 / 导入资产会永久丢失', () => {
  it('有导入资产：给红色警告，且必须点明「云端没有原件」', () => {
    const copy = deleteDialogCopy({ photos: 3, videos: 2 }, { photos: 100, videos: 10 }, checked)
    expect(copy.importAtRisk).toBe(5)
    // 数字要具体，不能是「有些照片」
    expect(copy.importWarning).toContain('5 个')
    expect(copy.importWarning).toContain('云端没有原件')
    expect(copy.importWarning).toContain('无法恢复')
  })

  it('有导入资产时不再说「全部来自 iCloud」——那会把风险说没', () => {
    const copy = deleteDialogCopy({ photos: 1, videos: 0 }, { photos: 50, videos: 0 }, checked)
    expect(copy.allSyncedNote).toBeNull()
  })

  it('纯 iCloud 库才说「全部来自同步、云端有原件」', () => {
    const copy = deleteDialogCopy(noAssets, { photos: 50, videos: 8 }, checked)
    expect(copy.importAtRisk).toBe(0)
    expect(copy.importWarning).toBeNull()
    expect(copy.allSyncedNote).toContain('云端仍有原件')
    // iCloud 那部分仍然单独说明（两类都有的情况下也要能只讲不清的部分）
    expect(copy.icloudNote).toContain('58 个')
  })

  it('两类都有：警告与说明并存，各自只讲自己那部分', () => {
    const copy = deleteDialogCopy({ photos: 2, videos: 1 }, { photos: 7, videos: 0 }, checked)
    expect(copy.importAtRisk).toBe(3)
    expect(copy.icloudCount).toBe(7)
    expect(copy.importWarning).toContain('3 个')
    expect(copy.icloudNote).toContain('7 个')
    // 两句不能互相污染：iCloud 那句不该出现「导入」，反之亦然
    expect(copy.icloudNote).not.toContain('导入')
    expect(copy.importWarning).not.toContain('副本')
  })

  it('空库：既没有警告也没有说明（没什么可说的时候就不要说）', () => {
    const copy = deleteDialogCopy(noAssets, noAssets, checked)
    expect(copy.importAtRisk).toBe(0)
    expect(copy.importWarning).toBeNull()
    expect(copy.icloudNote).toBeNull()
    // 空库仍会命中 allSyncedNote（0 导入 → 全部来自 iCloud），这是可以接受的：
    // 「没有导入照片」本身就是一句有用的真话
    expect(copy.allSyncedNote).not.toBeNull()
  })
})

describe('删库弹窗文案 / 按钮在这一步说清删的是什么', () => {
  it('未勾选：只是移除库，不提「删除照片」', () => {
    expect(deleteDialogCopy(noAssets, noAssets, idle).buttonLabel).toBe('确认删除')
  })

  it('勾选未确认：说明会删照片副本', () => {
    expect(deleteDialogCopy({ photos: 5, videos: 0 }, noAssets, checked).buttonLabel).toBe(
      '删除照片副本并移除库',
    )
  })

  it('已确认 + 有导入资产：按钮带上数量，让最后一次点击仍然看见后果', () => {
    const label = deleteDialogCopy({ photos: 4, videos: 1 }, noAssets, armed).buttonLabel
    expect(label).toContain('5 个导入照片')
    expect(label).toContain('永久删除')
  })

  it('已确认 + 无导入资产：普通永久删除文案', () => {
    expect(deleteDialogCopy(noAssets, { photos: 9, videos: 0 }, armed).buttonLabel).toBe('确认永久删除照片')
  })

  it('删除中：不再显示后果文案（操作已在进行，改按钮文字只会干扰）', () => {
    const label = deleteDialogCopy({ photos: 4, videos: 0 }, noAssets, {
      removePhotos: true,
      armed: true,
      deleting: true,
    }).buttonLabel
    expect(label).toBe('删除中…')
  })
})
