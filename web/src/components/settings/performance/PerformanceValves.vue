<script setup lang="ts">
/**
 * 性能与资源 · ⑤ 独立安全阀
 *
 * 从 PerformanceTab.vue 拆出：重型解码与长任务的固定并发上限及运行/等待数。
 */
import type { ResourceSnapshot, SchedulerSnapshot } from '../../../types'

defineProps<{
  scheduler: SchedulerSnapshot | null
  res: ResourceSnapshot | null
}>()
</script>

<template>
  <div class="valve-grid">
    <div class="valve-card">
      <div>
        <div class="valve-name">重型解码（HEIC / 视频抽帧）</div>
        <div class="valve-desc">
          单任务内存占用波动较大，限制同时运行数；视口缩略图请求优先于全库预热排队。
        </div>
      </div>
      <div class="valve-nums">
        <div class="valve-limit">
          {{ scheduler?.heavy.limit ?? res?.heavy.concurrency ?? '—' }} <small>并发上限</small>
        </div>
        <div class="valve-live">
          运行 {{ scheduler?.heavy.running ?? 0 }} · 等待 {{ scheduler?.heavy.waiting ?? 0 }}
        </div>
      </div>
    </div>
    <div class="valve-card">
      <div>
        <div class="valve-name">长任务（同步 / 导入 / 对齐 / 迁移）</div>
        <div class="valve-desc">
          跨照片库的全局并发上限；同一照片库内互斥，达到上限后排队等待，不拒绝任务。
        </div>
      </div>
      <div class="valve-nums">
        <div class="valve-limit">
          {{ scheduler?.tasks.limit ?? res?.tasks.maxConcurrent ?? '—' }} <small>并发上限</small>
        </div>
        <div class="valve-live">
          运行 {{ scheduler?.tasks.running ?? 0 }} · 等待 {{ scheduler?.tasks.waiting ?? 0 }}
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* ⑤ 安全阀 */
.valve-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}
.valve-card {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  padding: 9px 11px;
  border: 1px solid var(--pt-card-border);
  border-radius: 10px;
  background: var(--pt-card);
}
.valve-name {
  color: var(--text-1);
  font-size: 10.5px;
  font-weight: 650;
}
.valve-desc {
  margin-top: 3px;
  color: var(--text-3);
  font-size: 9.5px;
  line-height: 1.45;
}
.valve-nums {
  flex-shrink: 0;
  text-align: right;
}
.valve-limit {
  color: var(--text-1);
  font-size: 15px;
  font-weight: 700;
  line-height: 1.1;
}
.valve-limit small {
  color: var(--text-3);
  font-size: 9px;
  font-weight: 500;
}
.valve-live {
  margin-top: 3px;
  color: var(--text-3);
  font-size: 9px;
  white-space: nowrap;
}
@media (max-width: 760px) {
  .valve-grid {
    grid-template-columns: 1fr;
  }
}
</style>
