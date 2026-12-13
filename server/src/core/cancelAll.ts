/**
 * 一键叫停（阶段 3-9）：把散落在各 domain 的 cancel 收成一个入口。
 *
 * 为什么需要：改造前「停」这件事有五个接口（`/api/sync/cancel`、`/api/import/cancel`、
 * `/api/migrate/cancel`、`/api/clouddiff/cancel`、`/api/auth/cancel`），前端得按当前任务
 * 类型猜该调哪个。用户真正想说的是「都停下来，我要合盖走人」，而不是「停同步」。
 *
 * 五个里**刻意不叫 auth**：那是登录会话的中断，不是后台任务；一键叫停顺手把正在认证的
 * 用户踢出去，只会让人以为出了故障（差异已记进评估文档）。
 *
 * 与 `core/jobs.ts` 的分工：那边只回答「谁在跑」（只依赖 state 叶子模块），这边负责
 * 「动手停」（要调各 domain 的 cancel，必然把 domain 拉进依赖图）。混在一起会让
 * assertIdle 的调用点也背上整条流水线。
 *
 * 各 domain 的 cancel 本身都带守卫（不在跑就空转），这里仍然先看 `busyKinds()`：
 * 一是为了把「受理了哪些」如实回给前端，二是避免对空闲任务发取消信号——那会把
 * 状态写成 `cancelled`，让下一次任务启动前的快照看起来像「刚被取消过」。
 */
import { cancelCloudDiff } from '../clouddiff/index.js'
import { cancelImport } from '../import/index.js'
import { cancelMigrate } from '../migrate/index.js'
import { cancelSync } from '../icloudpd/sync.js'
import { JOB_LABEL, busyKinds, type JobKind } from './jobs.js'

export interface CancelAllResult {
  /** 已受理取消的任务（顺序与任务总线优先级一致） */
  cancelled: JobKind[]
  /** 在跑但停不下来的任务（当前只有扫描，以及已进入入库阶段的导入） */
  notCancellable: JobKind[]
  /** 给前端直接展示的一句话 */
  message: string
}

/**
 * 依次叫停四种长任务；扫描没有取消机制，如实回给调用方。
 *
 * 顺序按 `JOB_PRIORITY`：导入在收尾时可能自己排了一轮扫描，先停导入再谈扫描，
 * 用户看到的「还在转」才解释得通。
 */
export function cancelAll(): CancelAllResult {
  const busy = busyKinds()
  const cancelled: JobKind[] = []
  const notCancellable: JobKind[] = []

  if (busy.import) {
    // 返回 false = 已进入落库阶段（phase==='scanning'），此时中断会留下半批数据
    if (cancelImport()) cancelled.push('import')
    else notCancellable.push('import')
  }
  if (busy.sync) {
    cancelSync()
    cancelled.push('sync')
  }
  if (busy.clouddiff) {
    cancelCloudDiff()
    cancelled.push('clouddiff')
  }
  if (busy.migrate) {
    cancelMigrate()
    cancelled.push('migrate')
  }
  // 扫描不预留「半拆状态」：中断一轮扫描要么放弃删除对账、要么留下写了一半的批次，
  // 两者都会让下一轮对账的依据变得不可信，所以只等它自己跑完（分钟级）。
  if (busy.scan) notCancellable.push('scan')

  const parts: string[] = []
  if (cancelled.length > 0) {
    parts.push(`已请求取消：${cancelled.map((kind) => JOB_LABEL[kind]).join('、')}`)
  }
  if (notCancellable.includes('import')) parts.push('导入正在入库，本次无法取消，请稍候')
  if (notCancellable.includes('scan')) parts.push('照片库扫描不支持中途停止，请等待本轮扫描结束')
  const message = parts.length > 0 ? parts.join('；') : '当前没有正在执行的任务'

  return { cancelled, notCancellable, message }
}
