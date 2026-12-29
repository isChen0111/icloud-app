/**
 * 测试用的快照工厂。
 *
 * 为什么单独放一份：`/api/stats` 的形状被三个测试文件当输入（顶栏派生、任务 store、
 * 后面的调度器用例也可能要）。每个文件各抄一份 60 行的对象，等后端加一个字段时
 * 就得改三处，漏一处的人不会立刻发现 —— 类型检查能挡住字段缺失，挡不住语义漂移。
 *
 * 口径：只给「一切正常、刚扫完、没有任何任务」的默认值，用例通过 patch 声明它
 * 真正关心的那几个字段，读用例时一眼能看出这份快照特殊在哪。
 */
import type { Stats } from '../types'

export interface StatsPatch {
  scan?: Partial<Stats['scan']>
  thumbnails?: Partial<Stats['thumbnails']>
  sync?: Partial<Stats['sync']>
  import?: Partial<Stats['import']>
  task?: Stats['task']
  libraryTasks?: Stats['libraryTasks']
  library?: Stats['library']
  assets?: number
  dataVersion?: number
  thumbConcurrency?: number
  resources?: Stats['resources']
}

export function makeStats(patch: StatsPatch = {}): Stats {
  return {
    assets: patch.assets ?? 0,
    photos: 0,
    videos: 0,
    livePhotos: 0,
    dataVersion: patch.dataVersion ?? 1,
    totalBytes: null,
    totalSizeGB: null,
    thumbQueue: 0,
    thumbConcurrency: patch.thumbConcurrency ?? 4,
    ...(patch.resources ? { resources: patch.resources } : {}),
    thumbQueueMetrics: { running: 0, interactiveRunning: 0, interactiveWaiting: 0, cancelled: 0 },
    thumbnails: {
      status: 'done',
      total: 0,
      processed: 0,
      completed: 0,
      pending: 0,
      failed: 0,
      ...patch.thumbnails,
    },
    ignoredThumbnails: 0,
    scan: {
      status: 'done',
      libraryId: 1,
      runId: 1,
      source: 'idle',
      totalFiles: 0,
      scannedFiles: 0,
      assetsFound: 0,
      assetsAdded: 0,
      assetsChanged: false,
      message: '',
      ...patch.scan,
    },
    library: patch.library ?? {
      id: 1,
      name: '我的相册',
      account: null,
      authStatus: 'authed',
      lastSyncAt: null,
    },
    sync: {
      status: 'idle',
      phase: 'idle',
      watcherCollecting: false,
      libraryId: 1,
      kind: 'full',
      message: '',
      downloaded: 0,
      startedAt: null,
      finishedAt: null,
      errorKind: null,
      retryAttempt: 0,
      retryMax: 0,
      retryAt: null,
      log: [],
      ...patch.sync,
    },
    import: {
      status: 'idle',
      phase: 'idle',
      libraryId: 1,
      source: 'local',
      mode: 'copy',
      message: '',
      totalFiles: 0,
      processedFiles: 0,
      skipped: 0,
      exifPatched: 0,
      exifFailed: 0,
      exifSkipped: 0,
      exifMtimeFailed: 0,
      failedCount: 0,
      failures: [],
      cancelRequested: false,
      watcherCollecting: false,
      startedAt: null,
      finishedAt: null,
      ...patch.import,
    },
    task: patch.task ?? null,
    libraryTasks: patch.libraryTasks ?? {},
  }
}
