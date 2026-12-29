import type { SchedulerSnapshot } from '../../../types'

/** 实时预算视图（父级统一推导，预算卡片与状态胶囊/自动调节共用同一份口径） */
export interface LiveBudgetView {
  hasLive: boolean
  totalCapacity: number
  running: SchedulerSnapshot['running']
  waiting: SchedulerSnapshot['waiting']
  waitMs: SchedulerSnapshot['waitMs']
  sharedCapacity: number
  sharedMax: number
  sharedMin: number
  scanMax: number
  runningTotal: number
  sharedRunning: number
  idle: number
  overShared: number
}

export interface AdaptiveView {
  value: number
  min: number
  max: number
  sample: NonNullable<SchedulerSnapshot['adaptive']['lastSample']> | null
  healthyStreak: number
  lastAdjustedAt: number
}
