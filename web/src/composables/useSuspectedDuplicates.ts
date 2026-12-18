/**
 * 「有没有新发现的疑似重复」——顶栏提示的取数逻辑（3.5-15 的可见性补丁）
 *
 * 实际状态放在 Pinia store `stores/duplicates.ts`：顶栏与设置页共用同一份计数，
 * 全局只发一条轻量 `/api/duplicates/counts`，不再各自拉完整列表。
 *
 * 这里保留原来的 composable 形状（返回 ref + 方法），顶栏调用方无需改变：
 *  - 只在 dataVersion 变化且扫描不在进行中时取数（1.5 秒轮询不会反复触发）；
 *  - 同一版本、同一库已加载/在途时不重复请求；
 *  - 换库立刻归零并丢弃旧库在途响应。
 */
import { computed, toRef } from 'vue'
import { useDuplicatesStore } from '../stores/duplicates'

export function useSuspectedDuplicates() {
  const store = useDuplicatesStore()

  return {
    count: toRef(store, 'suspectedCount'),
    handled: toRef(store, 'handledCount'),
    visible: computed(() => store.visible),
    version: toRef(store, 'version'),
    dismiss: store.dismiss,
    ensureLoaded: store.ensureLoaded,
    applyCounts: store.applyCounts,
  }
}
