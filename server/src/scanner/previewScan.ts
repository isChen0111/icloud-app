/**
 * 搬运期间的自适应预览扫描触发器（导入 / iCloud 同步共用）
 *
 * 背景：批量落盘时若 watcher 开着，`awaitWriteFinish` 会为每个文件反复 stat，事件还会
 * 把扫描压成一串重复全库扫描；停掉 watcher 后如果只等结束时的全量扫描，用户要盯很久空墙。
 * 旧导入因此加了「每 100 个文件且间隔 ≥20 秒」的固定周期扫描，但首屏仍要等百张或 20 秒，
 * 大库导入时固定 100 张又会在快盘上触发几十次全库扫描。
 *
 * 现在的节奏是「首屏快、后续稀」：
 *   - 第 1 次：仅需少量新文件（默认 5）且短间隔（默认 2 秒）就扫，让照片墙尽早出一屏；
 *   - 后续：文件阈值与最小间隔逐次翻倍（最多 8 倍），间隔封顶 120 秒——
 *     几万张的大导入后段不再几分钟一次的反复全库遍历；
 *   - `everyFiles <= 0` 关闭全部周期扫描（测试与极端省电场景）；
 *   - `minIntervalMs = 0` 时首次间隔也为 0（测试免等待）。
 *
 * 语义刻意保持「丢了也不影响正确性」：回到结束时编排层总会做一次最终全量扫描；
 * 这里只负责「早点看到」。同一时刻只派发一轮（单飞），扫描在忙时跳过、等下一次触发。
 */
import type { ScanSource } from './state.js'

const FIRST_SCAN_FILES_DEFAULT = 5
const FIRST_SCAN_INTERVAL_CAP_MS = 2_000
const MAX_BACKOFF_MULTIPLIER = 8
const MAX_INTERVAL_MS = 120_000

export interface AdaptivePreviewScanOptions {
  source: Exclude<ScanSource, 'idle'>
  /** 后续每次最少新增文件数（基准） */
  everyFiles: number
  /** 后续最小间隔（基准） */
  minIntervalMs: number
  /** 当前库是否已有扫描在跑（在跑则跳过本轮，不推进计数） */
  isScanBusy: () => boolean
  /** 真正派发一轮扫描；返回值用于单飞解锁，失败由调用方/日志记录 */
  dispatch: () => Promise<void> | void
  onError?: (err: unknown) => void
  /** 测试注入；默认 Date.now */
  now?: () => number
}

export interface AdaptivePreviewScan {
  /** 每新增处理完一个文件（或同步下载一项）调用；参数是累计进度 */
  onProgress(processed: number): void
  /** 测试/诊断用：已派发轮次 */
  dispatchedCount(): number
}

export function createAdaptivePreviewScan(opts: AdaptivePreviewScanOptions): AdaptivePreviewScan {
  const now = opts.now ?? Date.now
  const baseFiles = Math.max(1, Math.floor(opts.everyFiles))
  const baseInterval = Math.max(0, opts.minIntervalMs)
  const firstFiles = Math.min(FIRST_SCAN_FILES_DEFAULT, baseFiles)
  const firstInterval = Math.min(FIRST_SCAN_INTERVAL_CAP_MS, baseInterval)

  let running = false
  let dispatchCount = 0
  let lastDispatchAt = 0
  let lastProcessed = 0

  return {
    onProgress(processed: number): void {
      if (opts.everyFiles <= 0) return // 0 = 关闭周期扫描（测试/省电）
      if (running) return
      const multiplier = Math.min(MAX_BACKOFF_MULTIPLIER, 2 ** Math.max(0, dispatchCount - 1))
      const filesNeeded = dispatchCount === 0 ? firstFiles : baseFiles * multiplier
      const intervalNeeded =
        dispatchCount === 0 ? firstInterval : Math.min(MAX_INTERVAL_MS, baseInterval * multiplier)
      if (processed - lastProcessed < filesNeeded) return
      if (now() - lastDispatchAt < intervalNeeded) return
      if (opts.isScanBusy()) return

      running = true
      dispatchCount += 1
      lastDispatchAt = now()
      lastProcessed = processed
      let result: Promise<void> | void
      try {
        result = opts.dispatch()
      } catch (err) {
        running = false
        opts.onError?.(err)
        return
      }
      Promise.resolve(result)
        .catch((err: unknown) => {
          opts.onError?.(err)
        })
        .finally(() => {
          running = false
        })
    },
    dispatchedCount: () => dispatchCount,
  }
}
