/**
 * 删库确认弹窗的文案决策（S4）
 *
 * 为什么把这套判断抽成纯函数而不是留在 `.vue` 里：
 *
 * 库里的照片分两类，删掉的后果**完全不同**——
 *   - `icloud/`：同步下来的副本，云端有原件，删了能再同步回来
 *   - `import/`：上传或本机迁移进来的，**云端没有原件**，删了就永久没了
 *
 * 原来的弹窗只有一句「云端 iCloud 原片永不删除」。这句话对导入库来说是**假的**：
 * 用户勾上「同时删除照片根」，看到这句会以为云端还有备份，实际删掉的是唯一一份。
 *
 * 所以这里输出的每一句话都必须按来源分开讲，不能有一句笼统的「云端不受影响」。
 * 这套判断值得单测，因为它是用户做决定的唯一依据——后端那道 409 是兜底，
 * 不是用来替代「把话说清楚」的。
 */

export interface SourceCountsLike {
  photos: number
  videos: number
}

export interface DeleteDialogCopy {
  /** 勾选后「会永久丢失」的数量（导入来源的照片 + 视频）；0 表示这个库没有独占内容 */
  importAtRisk: number
  /** iCloud 来源的数量（云端仍有原件，删了能同步回来） */
  icloudCount: number
  /** 红色警告：这批导入内容删了就没有第二份了。无导入资产时为 null */
  importWarning: string | null
  /** 中性说明：这个库全部来自 iCloud 同步。有导入资产时为 null */
  allSyncedNote: string | null
  /** 中性说明：其中 iCloud 那部分是副本，云端原件不受影响。无 iCloud 资产时为 null */
  icloudNote: string | null
  /** 二次确认按钮文案 */
  buttonLabel: string
}

/**
 * @param imported 导入来源的资产数
 * @param icloud   iCloud 来源的资产数
 * @param state   当前弹窗处于哪一步：未勾选 / 勾选未确认 / 已确认
 */
export function deleteDialogCopy(
  imported: SourceCountsLike,
  icloud: SourceCountsLike,
  state: { removePhotos: boolean; armed: boolean; deleting: boolean },
): DeleteDialogCopy {
  const importAtRisk = imported.photos + imported.videos
  const icloudCount = icloud.photos + icloud.videos

  const importWarning =
    importAtRisk > 0
      ? `这个库里有 ${importAtRisk} 个「导入」的照片/视频，删除后无法恢复。` +
        `它们是你上传或从本机迁移进来的，云端没有原件，删掉就没有第二份了。`
      : null

  const allSyncedNote =
    importAtRisk === 0
      ? '这个库没有导入来源的照片，全部内容都来自 iCloud 同步——云端仍有原件，删掉之后重新同步即可拿回来。'
      : null

  const icloudNote =
    icloudCount > 0 ? `来自 iCloud 的 ${icloudCount} 个照片/视频是同步下来的副本，云端原件不受影响。` : null

  let buttonLabel: string
  if (state.deleting) {
    buttonLabel = '删除中…'
  } else if (state.armed) {
    // 这一下是真删，按钮自己该说清删的是什么
    buttonLabel = importAtRisk > 0 ? `永久删除（含 ${importAtRisk} 个导入照片）` : '确认永久删除照片'
  } else if (state.removePhotos) {
    buttonLabel = '删除照片副本并移除库'
  } else {
    buttonLabel = '确认删除'
  }

  return { importAtRisk, icloudCount, importWarning, allSyncedNote, icloudNote, buttonLabel }
}
