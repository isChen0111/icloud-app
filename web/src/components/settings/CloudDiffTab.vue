<script setup lang="ts">
/**
 * 设置中心 · 云端对齐检查页（设计稿 ④ 第二个导航页）
 *
 * 入口页只做「说明 + 发起 + 看摘要」，完整结果在 CloudDiffDialog。这样分工的理由：
 * 导航项的作用是切页面，点一下就盖上来一个窗口会和其他两页行为不一致，
 * 也会让人以为「这功能就是个弹窗」。
 *
 * 只动本地：删的是本机 `icloud/` 下「云端已不存在」的副本，不进回收、删了不可恢复；
 * 云端清单只读。所以页面标题下面第一句就把这件事写清楚，摘要行给出「要不要进去」的判断依据。
 *
 * 从 SettingsView 拆出的边界：本页需要的全部状态（摘要/运行态/发起态/错误）
 * 只有本页用，父级不需要知道；父级只提供「当前是哪个库」和「库里数据可能变了」的回调。
 */
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { fetchCloudDiffState, startCloudDiff, cancelCloudDiff } from '../../api/client'
import { selectedLibraryId } from '../../stores/librarySelection'
import type { LibraryInfo, CloudDiffSummary } from '../../types'
import CloudDiffDialog from '../CloudDiffDialog.vue'
import { usePolling } from '../../composables/usePolling'

const props = defineProps<{
  /** 当前激活库（发起对齐与会话标题都只对当前库有意义）；无库时为 null，两个按钮锁死 */
  activeLib: LibraryInfo | null
  /** 标题上的库名（无库时是「当前库」占位） */
  activeLibName: string
}>()

const emit = defineEmits<{
  /**
   * 对齐结果的清理动作改动了库内容（删了本地副本）。
   *
   * 本页只能刷新自己的摘要；库卡片上的数量与顶栏统计快照在父级那边，
   * 所以这里只报「变了」，由父级决定重拉什么——边界是「谁的数据谁刷新」。
   */
  changed: []
}>()

/**
 * 最近一次云端对比的摘要（状态条 + 报告）。
 *
 * 为什么入口页也显示：这些数字原先只在检查窗口里，用户为了看「上次什么时候比的、
 * 有没有差异」得先点开窗口再扫一眼。摘要放在入口旁边，等于把「要不要进去」的判断依据
 * 提到前面来 —— 全一致的话多数人不需要进去。
 */
const diffReport = ref<CloudDiffSummary | null>(null)
const diffRunning = ref(false)
/** 运行中的阶段文案（后端给的，如「正在读取云端清单… 已解析 N 项」），比固定一句话准 */
const diffMessage = ref('')
/** 拉过一次（成功或失败都算）：用来区分「还没查」和「确实没有记录」 */
const diffLoaded = ref(false)
/** 本页发起的请求还在路上（按钮进入「正在发起…」，兼防连点） */
const diffStarting = ref(false)
/** 发起失败的文案（后端 409 的互斥原因就地显示，不弹窗） */
const diffError = ref('')

/** 待做云端对齐检查的照片库（打开 CloudDiffDialog；null=关闭） */
const cloudDiffTarget = ref<LibraryInfo | null>(null)

/**
 * 云端对比摘要的轮询（1 秒，与检查窗口同频）。
 *
 * 为什么本页也要轮询：对比是本页发起的，按钮点完就得有反馈；不轮询的话
 * 摘要会一直停在「正在对比」。本页挂载期间才跑，切走即停——任务本身在服务端继续，
 * 回来时 loadDiffStatus 会重新接上。
 */
const diffPolling = usePolling(loadDiffStatus, { interval: 1000, immediate: false })

/** 返回「拉完之后是否仍在跑」，调用方据此决定是否继续轮询 */
async function loadDiffStatus(): Promise<boolean> {
  try {
    const res = await fetchCloudDiffState()
    diffReport.value = res.report
    diffRunning.value = res.state?.status === 'running'
    diffMessage.value = diffRunning.value ? (res.state?.message ?? '') : ''
  } catch {
    // 摘要拿不到不影响本页主体（入口按钮照用）
    diffRunning.value = false
  } finally {
    diffLoaded.value = true
  }
  return diffRunning.value
}

/**
 * 入口页直接发起对比（不打开窗口）。
 *
 * 入口页本身就是发起面板，窗口只负责看结果与处置。
 * 失败（同步/导入/扫描在跑 → 409）把后端原话贴在按钮下方——这类冲突都是「等一会儿再点」，
 * 弹窗反而要用户多点一次关闭。
 */
async function startDiffHere(): Promise<void> {
  if (diffStarting.value || diffRunning.value) return
  diffStarting.value = true
  diffError.value = ''
  try {
    await startCloudDiff()
    diffRunning.value = true
    diffMessage.value = '已开始对比，正在校准本地索引…'
    diffPolling.start()
  } catch (err) {
    diffError.value = err instanceof Error ? err.message : String(err)
  } finally {
    diffStarting.value = false
  }
}

async function cancelDiffHere(): Promise<void> {
  try {
    await cancelCloudDiff()
  } catch {
    // 取消失败多半是任务刚好结束：下面重新拉一次状态即可，不额外报错
  }
  diffPolling.stop()
  diffRunning.value = false
  diffMessage.value = ''
  await loadDiffStatus()
}

function openCloudDiff(lib: LibraryInfo): void {
  cloudDiffTarget.value = lib
}

function closeCloudDiff(): void {
  cloudDiffTarget.value = null
  // 窗口里可能刚跑完一次对比，摘要必须跟上，否则这里显示的还是上一次的。
  // 窗口关闭不等于任务取消（后端仍在跑），所以若还在跑就得把本页轮询接回来
  void loadDiffStatus().then((running) => {
    if (running) diffPolling.start()
  })
}

/**
 * 检查窗口里执行了清理：删的是本地 icloud/ 下的原图与 assets 行。
 *
 * 本页刷新摘要，父级刷新库卡片数量与顶栏统计。不碰照片墙的滚动位置与选中态——
 * 用户此刻多半还在设置页，回墙时会自己按需加载。
 */
function onDialogChanged(): void {
  void loadDiffStatus()
  emit('changed')
}

/** 报告里的时间戳转成「2026/12/9 19:45」，不用 toLocaleString 是因为各语区格式不一 */
function formatWhen(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`
}

/**
 * 挂载即接上：后端可能正在跑（用户上次没等完就切走了），这时摘要要立即反映运行态。
 *
 * 原实现是父级 `watch(tab)` 里做「切走停、切回拉」，拆成独立组件后
 * 「挂载/卸载」天然等价于「切到/切走」，watch 那层就多余了。
 */
onMounted(() => {
  void loadDiffStatus().then((running) => {
    if (running) diffPolling.start()
  })
})
onBeforeUnmount(() => {
  diffPolling.stop()
})
</script>

<template>
  <div class="settings-title">
    云端对齐检查<i class="settings-title-chip">· 当前库「{{ activeLibName }}」</i>
  </div>
  <div class="settings-sub">用云端清单核对本地 <code>icloud/</code> 目录，只动本地副本，不改云端。</div>

  <!-- 最近一次对比的摘要：把「要不要进去看」的判断依据提到入口之前 -->
  <div class="cd-summary" :class="{ running: diffRunning }">
    <template v-if="diffRunning">
      <span class="cd-sum-dot busy" aria-hidden="true" />
      <span>{{ diffMessage || '正在对比云端清单…' }}</span>
    </template>
    <template v-else-if="diffReport">
      <span class="cd-sum-dot" :class="diffReport.integrity.ok ? 'ok' : 'bad'" aria-hidden="true" />
      <span>上次对比 {{ formatWhen(diffReport.createdAt) }}</span>
      <span class="cd-sum-sep">·</span>
      <span> 本地 {{ diffReport.counts.localFiles }} 文件 / 云端 {{ diffReport.counts.cloudFiles }} 项 </span>
      <span class="cd-sum-sep">·</span>
      <span>两侧一致 {{ diffReport.counts.matched }}</span>
      <span class="cd-sum-sep">·</span>
      <span :class="{ emph: diffReport.counts.cloudOnly > 0 }">
        云端独有 {{ diffReport.counts.cloudOnly }}
      </span>
      <span class="cd-sum-sep">·</span>
      <span :class="{ emph: diffReport.counts.localOnly > 0 }">
        本地独有 {{ diffReport.counts.localOnly }}
      </span>
      <span class="cd-sum-sep">·</span>
      <span>待确认 {{ diffReport.counts.review }}</span>
      <span class="cd-sum-result" :class="diffReport.integrity.ok ? 'ok' : 'bad'">
        {{ diffReport.integrity.ok ? '结果可用' : '结果不可信' }}
      </span>
    </template>
    <template v-else-if="diffLoaded">
      <span class="cd-sum-dot" aria-hidden="true" />
      <span>还没有对比记录，点「开始对齐检查」跑一次就能看到结果。</span>
    </template>
  </div>

  <!-- 三行实体清单而不是一句话罗列：这三类的处置方式完全不同，值得分开写清楚。
       第三类用「待确认」而不是「同名但内容不同」——对齐结果的第三种分组包含
       目录漂移 / 同名多份 / 实况缺件三种原因，只写「内容不同」会窄化。 -->
  <ul class="cd-facts">
    <li>
      <span class="cd-dot add" aria-hidden="true" />
      <span class="cd-k">云端有 · 本地没有</span>
      <span class="cd-v">勾选后补下载回本机，云端不动</span>
      <span class="cd-flag add">可补下载</span>
    </li>
    <li>
      <span class="cd-dot clean" aria-hidden="true" />
      <span class="cd-k">本地有 · 云端已删</span>
      <span class="cd-v">确认后直接从磁盘删除，不可恢复</span>
      <span class="cd-flag clean">可清理</span>
    </li>
    <li>
      <span class="cd-dot hold" aria-hidden="true" />
      <span class="cd-k">待确认</span>
      <span class="cd-v">目录漂移 / 同名多份 / 实况缺件，只标出来交给你判断</span>
      <span class="cd-flag hold">只读</span>
    </li>
  </ul>

  <!-- 动作行：发起在本页，看结果才进窗口。以前只有一颗「打开检查窗口」，
       真正的「开始对比」藏在窗口底部 —— 等于为了跑一次检查要先开一个窗口。 -->
  <div class="cd-actions">
    <!-- 发起中 / 执行中：按钮原地变转圈态，位置不动。
         不用「把按钮换成取消」的做法：换成取消后按钮宽度会跳，而且看不出
         「它在跑」——转圈 + 文案才说明任务在推进，取消另起一颗在旁边。 -->
    <button
      v-if="diffStarting || diffRunning"
      class="btn-ghost lib-action accent running"
      type="button"
      disabled
      :title="diffMessage || '正在对齐检查…'"
    >
      <span class="cd-spin" aria-hidden="true" />
      {{ diffRunning ? '对齐检查中…' : '正在发起…' }}
    </button>
    <button
      v-else
      class="btn-ghost lib-action accent"
      type="button"
      :disabled="!activeLib"
      :title="activeLib ? '读取云端清单并与本地 icloud/ 目录比对（只读，不改云端）' : '当前没有选中的照片库'"
      @click="startDiffHere()"
    >
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <path d="M2.6 6.4A5.4 5.4 0 0 1 12 4.9" />
        <path d="M12.4 2.7v2.6H9.8" />
        <path d="M13.4 9.6A5.4 5.4 0 0 1 4 11.1" />
        <path d="M3.6 13.3v-2.6h2.6" />
      </svg>
      {{ diffReport ? '重新对齐检查' : '开始对齐检查' }}
    </button>
    <button
      v-if="diffRunning"
      class="btn-ghost lib-action"
      type="button"
      title="中断本次对比（云端清单读取会停，本地不受影响）"
      @click="cancelDiffHere()"
    >
      取消
    </button>
    <button
      class="btn-ghost lib-action"
      type="button"
      :disabled="!activeLib"
      :title="activeLib ? '查看三类清单，勾选补下载或清理本地副本' : '当前没有选中的照片库'"
      @click="activeLib && openCloudDiff(activeLib)"
    >
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <path d="M4.5 12.3h7.2a2.5 2.5 0 0 0 .3-5 3.7 3.7 0 0 0-7-.9 3.3 3.3 0 0 0-.5 5.9Z" />
        <path d="m5.9 9.4 1.4 1.4 2.7-2.7" />
      </svg>
      打开检查窗口
    </button>
  </div>
  <p v-if="diffError" class="cd-error" role="alert">{{ diffError }}</p>
  <p class="settings-hint">检查本身只读：不改云端、不删文件；清理要你在结果里确认后才执行。</p>

  <!-- 云端对齐检查窗口：只读云端清单、只删本地副本 -->
  <CloudDiffDialog
    v-if="cloudDiffTarget"
    :library-id="cloudDiffTarget.id"
    :library-name="cloudDiffTarget.name"
    :active="cloudDiffTarget.id === selectedLibraryId"
    @close="closeCloudDiff"
    @changed="onDialogChanged"
  />
</template>

<style scoped>
.settings-title {
  font-size: 15px;
  font-weight: 700;
}
.settings-sub {
  margin-top: 4px;
  margin-bottom: 14px;
  color: var(--text-2);
  font-size: 11.5px;
  line-height: 1.55;
}
/* 内容页标题右侧的「当前库」限定语：不并进主标题（库名可改、可能很长） */
.settings-title-chip {
  margin-left: 9px;
  font-size: 11px;
  font-weight: 400;
  color: var(--text-3);
  letter-spacing: 0.2px;
}
.settings-hint {
  margin: 12px 0 0;
  font-size: 10.5px;
  line-height: 1.65;
  color: var(--text-3);
}

/* 最近一次对比摘要：一行读完「什么时候比的 / 两侧各多少 / 有没有差异 / 结果能不能用」。
 * 放在入口按钮上方，用户不必先打开检查窗口才知道该不该进去。
 * 与详情大图缓存的合计条同一口径：浅底 + 卡片描边 + 10px 圆角。 */
.cd-summary {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 7px;
  margin: 0 0 12px;
  padding: 10px 12px;
  border: 1px solid var(--border-card);
  border-radius: 10px;
  background: var(--surface-soft);
  font-size: 11.5px;
  line-height: 1.55;
  color: var(--text-2);
}
.cd-sum-dot {
  flex: 0 0 auto;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--text-3);
}
.cd-sum-dot.ok {
  background: var(--ok);
}
.cd-sum-dot.bad {
  background: var(--danger);
}
.cd-sum-dot.busy {
  background: var(--accent);
  animation: cd-sum-pulse 1.1s ease-in-out infinite;
}
@keyframes cd-sum-pulse {
  50% {
    opacity: 0.35;
  }
}
.cd-sum-sep {
  color: var(--text-3);
  opacity: 0.7;
}
/* 有差异的两项加粗：这是用户真正要找的信息 */
.cd-summary .emph {
  color: var(--text-1);
  font-weight: 600;
}
.cd-sum-result {
  margin-left: 2px;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 10.5px;
  font-weight: 600;
}
.cd-sum-result.ok {
  background: var(--ok-soft);
  color: var(--ok);
}
.cd-sum-result.bad {
  background: color-mix(in srgb, var(--danger) 12%, transparent);
  color: var(--danger);
}
@media (prefers-reduced-motion: reduce) {
  .cd-sum-dot.busy {
    animation: none;
  }
}

/* 云端对齐检查页的三类结果：一行一条，左色点 + 「类别」，中「处置」，右「能不能动手」。
 *
 * 用 grid 而不是「flex + 固定宽度标签」：类别名长短不一（「待确认」三字 vs 九字），
 * 固定宽度会让短行右边空出一块、各行说明文字的起始位置对不齐；
 * 这里 k 列按内容自适应、v 列吃掉剩余空间、标签恒贴右，三行左边缘严格对齐。
 */
.cd-facts {
  margin: 0 0 16px;
  padding: 0;
  list-style: none;
  border: 1px solid var(--border-card);
  border-radius: 10px;
  background: var(--surface-card);
  overflow: hidden;
}
.cd-facts li {
  display: grid;
  grid-template-columns: 6px auto minmax(0, 1fr) auto;
  align-items: center;
  gap: 4px 10px;
  padding: 10px 14px;
}
.cd-facts li + li {
  border-top: 1px solid var(--border-soft);
}
/* 色点只做语义锚点（蓝=能补回、琥珀=能清掉、灰=只读），不参与文字层级 */
.cd-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
}
.cd-dot.add {
  background: var(--accent-strong);
}
.cd-dot.clean {
  background: var(--warn);
}
.cd-dot.hold {
  background: var(--text-3);
}
.cd-k {
  color: var(--text-1);
  font-size: 12px;
  font-weight: 600;
  white-space: nowrap;
}
.cd-v {
  color: var(--text-2);
  font-size: 11.5px;
  line-height: 1.5;
}
/* 右侧动作标签：直接回答「这行能不能动手」，与左侧色点同色系、但更淡 */
.cd-flag {
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 10.5px;
  font-weight: 600;
  white-space: nowrap;
}
.cd-flag.add {
  background: color-mix(in srgb, var(--accent-strong) 10%, transparent);
  color: var(--accent-ink);
}
.cd-flag.clean {
  background: var(--warn-soft);
  color: var(--warn);
}
.cd-flag.hold {
  border: 1px solid var(--border-card);
  color: var(--text-3);
}
/* 动作行：发起（主）在左、看结果（次）在右，窄屏自然换行。
 * 主按钮用淡蓝底的理由见下方 .btn-ghost.lib-action.accent —— 整页只有这一个动作。 */
.cd-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
/* 发起失败（多为 409：同步/导入/扫描占着）：就地一行说明，不弹窗。
 * 这类冲突都是「等一会儿再点」，弹窗只会多一次关闭动作 */
.cd-error {
  margin: 8px 0 0;
  font-size: 11.5px;
  line-height: 1.5;
  color: var(--danger);
}
/* 执行中的转圈：用 currentColor，主按钮是蓝字就转蓝圈。
 * 和 .lib-inactive-bar .spinner 同款，但去掉 margin-right —— 这里靠父级 gap 排版 */
.cd-spin {
  width: 11px;
  height: 11px;
  flex-shrink: 0;
  border: 2px solid color-mix(in srgb, currentColor 22%, transparent);
  border-top-color: currentColor;
  border-radius: 50%;
  animation: cd-spin 0.8s linear infinite;
}
@keyframes cd-spin {
  to {
    transform: rotate(360deg);
  }
}
@media (prefers-reduced-motion: reduce) {
  .cd-spin {
    animation-duration: 3s;
  }
}

/* ---- 与库卡片页共用的按钮基类（scoped 不穿透，各页各留一份） ---- */
.btn-ghost {
  padding: 4px 10px;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: transparent;
  color: var(--text-2);
  font: inherit;
  font-size: 11.5px;
  cursor: pointer;
}
.btn-ghost:hover {
  background: var(--bg-field-hover);
  color: var(--text-1);
}
.btn-ghost:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
/* 动作栏按钮：白底 + 灰边 + 深色字 + 极轻阴影，尺寸对齐 DetailCacheTab 的行内按钮。
 * 淡蓝底只留给「发起对齐」这一颗（整页唯一动作），不与并排按钮抢主次。 */
.btn-ghost.lib-action {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  padding: 0 12px;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: var(--bg-panel);
  color: var(--text-1);
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
  box-shadow: 0 1px 2px rgb(15 23 42 / 4%);
  transition:
    border-color 0.16s ease,
    color 0.16s ease,
    box-shadow 0.16s ease;
}
/* hover 只换边线和字色，底仍保持白 */
.btn-ghost.lib-action:hover:not(:disabled) {
  background: var(--bg-panel);
  border-color: var(--accent-strong);
  color: var(--accent-strong);
  box-shadow: 0 2px 6px color-mix(in srgb, var(--accent-strong) 12%, transparent);
}
.btn-ghost.lib-action:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}
.btn-ghost.lib-action:focus-visible {
  outline: 2px solid var(--accent-strong);
  outline-offset: 2px;
}
.btn-ghost.lib-action.accent {
  border-color: color-mix(in srgb, var(--accent-strong) 40%, transparent);
  background: color-mix(in srgb, var(--accent-strong) 8%, transparent);
  color: var(--accent-ink);
}
.btn-ghost.lib-action.accent:hover:not(:disabled) {
  border-color: var(--accent-strong);
  background: color-mix(in srgb, var(--accent-strong) 15%, transparent);
  color: var(--accent-ink);
}
/* 执行中的主按钮虽然 disabled，但不该被压暗：它表达的是「正在进行」，
 * 沿用 :disabled 的 0.6 透明度读起来像「这功能坏了/不可用」。转圈本身就说明不能点。 */
.btn-ghost.lib-action.running:disabled {
  opacity: 1;
  cursor: default;
}
.btn-ghost.lib-action svg {
  width: 12px;
  height: 12px;
  flex-shrink: 0;
  fill: none;
  stroke: currentColor;
  stroke-width: 2;
  stroke-linecap: round;
  stroke-linejoin: round;
}

/* 窄屏下三类结果改为两行：类别与标签同行，说明文字落到下一行左对齐 */
@media (max-width: 640px) {
  .cd-facts li {
    grid-template-columns: 6px minmax(0, 1fr) auto;
    row-gap: 2px;
  }
  .cd-v {
    grid-column: 2 / -1;
  }
}
</style>
