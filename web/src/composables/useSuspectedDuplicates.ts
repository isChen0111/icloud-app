/**
 * 「有没有新发现的疑似重复」——顶栏那条提示的取数逻辑（3.5-15 的可见性补丁）
 *
 * 为什么需要它：疑似重复的入口原来只长在「设置 → 照片库管理 → 当前库卡片」里，
 * 而触发它的动作（复制一张到 `import/` 再扫描）发生在照片墙。扫描跑完、候选出现了，
 * 主界面一点动静都没有 —— 用户根本没理由跑去设置页翻。这条提示就是把那件事说出来。
 *
 * 三条设计取舍：
 *  1. **不塞进 /api/stats**：那个接口每 1.5 秒被轮询一次，而重复检测是一条自连接
 *     （`import` 侧逐行按 (filename, date_taken) 找 `icloud` 侧），放进轮询等于让
 *     每台机器每 1.5 秒跑一遍全库配对。这里只在**扫描收尾**和**挂载**时各取一次。
 *  2. **扫描中不取**：跑到一半取到的数会随着后面入库的行继续变，提示会闪。
 *     等 `status !== 'scanning'` 再取，一次到位。
 *  3. **失败静默**：这是「顺便告诉你一声」，读不到就当没有，不许自己变成错误源
 *     （真要看细节，用户进设置页时那边会说明）。
 */
import { computed, ref, watch } from 'vue'
import { fetchDuplicates } from '../api/client'
import { useTaskStore } from '../stores/tasks'

export function useSuspectedDuplicates() {
  const tasks = useTaskStore()

  const count = ref(0)
  const handled = ref(0)
  /** 这批候选是在哪个数据版本之后取到的；「知道了」只对这个版本有效 */
  const version = ref<number | null>(null)
  const dismissedVersion = ref<number | null>(null)
  /** 已经取过数的数据版本：版本不变不重复请求（轮询里 status 会在 done 上停住） */
  let fetchedVersion: number | null = null

  const visible = computed(() => count.value > 0 && dismissedVersion.value !== version.value)

  function reset(): void {
    count.value = 0
    handled.value = 0
    version.value = null
    dismissedVersion.value = null
    fetchedVersion = null
  }

  async function refresh(currentVersion: number): Promise<void> {
    try {
      const res = await fetchDuplicates()
      count.value = res.suspectedCount
      handled.value = res.resolvedCount + res.ignoredCount
      version.value = currentVersion
    } catch {
      // 读不到就不提示：宁可少说一句，也不要让一条提示把顶栏变成报错现场
    }
  }

  /** 用户点了「先不管」：本数据版本的这批不再出现，下次数据变化带出新候选还会再提示 */
  function dismiss(): void {
    dismissedVersion.value = version.value
  }

  watch(
    () => {
      const s = tasks.stats
      if (!s) return null
      return { dataVersion: s.dataVersion, status: s.scan.status, libraryId: s.library?.id ?? 0 }
    },
    (next, prev) => {
      if (!next) return
      // 换库：上一个库的候选立刻作废。留着会点进别人的库，对不上
      if (prev && next.libraryId !== prev.libraryId) reset()
      if (next.status === 'scanning') return
      if (next.dataVersion === fetchedVersion) return
      fetchedVersion = next.dataVersion
      void refresh(next.dataVersion)
    },
    { immediate: true },
  )

  return { count, handled, visible, dismiss, refresh }
}
