<script setup lang="ts">
/**
 * CloudDiffDialog —— 云端对齐检查窗口
 *
 * 单向语义：云端是事实源，本窗口**只清理本地 icloud/ 下的副本**，不写云端。
 * 三组列表：
 *   - 云端独有：只读（本地没有原图，物理上无法预览）
 *   - 本地独有：可勾选 → 确认后直接从磁盘删除（不可恢复）
 *   - 待确认：只读 + 原因 + 「在新标签页查看」，由用户去照片墙人工处理
 *
 * 为什么列表分页而不是一次性渲染：差异可能有几千条，一次性塞进 DOM 会卡死；
 * 选中集用 Set 跨页保存，全选走 `/ids` 接口一次拿全，不靠前端逐页拼。
 */
import { computed, onMounted, ref } from 'vue'
import {
  applyCloudDiff,
  cancelCloudDiff,
  fetchCloudDiffIds,
  fetchCloudDiffItems,
  fetchCloudDiffState,
  startCloudDiff,
} from '../api/client'
import ModalShell from './base/ModalShell.vue'
import { Z } from '../utils/layers'
import { usePolling } from '../composables/usePolling'
import type { CloudDiffGroup, CloudDiffState, CloudDiffSummary, LocalOnlyItem, ReviewItem } from '../types'
import CloudDiffSummaryPanel from './clouddiff/CloudDiffSummary.vue'
import CloudDiffList from './clouddiff/CloudDiffList.vue'
import CloudDiffPreview from './clouddiff/CloudDiffPreview.vue'
import CloudDiffFooter from './clouddiff/CloudDiffFooter.vue'
import { formatBytes, formatTime, isLocalOnly, isReview, type DiffItem } from './clouddiff/cloudDiffHelpers'

const props = defineProps<{ libraryId: number; libraryName: string; active: boolean }>()
const emit = defineEmits<{ close: []; changed: [] }>()

/* ---------- 状态 ---------- */
const state = ref<CloudDiffState | null>(null)
const report = ref<CloudDiffSummary | null>(null)
/** 当前已加载的是哪份报告（用于判断「报告换了 → 重新拉列表」） */
const loadedRunId = ref('')

/* ---------- 列表 ---------- */
const group = ref<CloudDiffGroup>('localOnly')
const items = ref<DiffItem[]>([])
const total = ref(0)
const loadingItems = ref(false)
const itemError = ref('')
/** 请求序号：快速切 tab 时丢弃过期响应 */
let itemsSeq = 0

/* ---------- 选择 / 预览 ---------- */
const selected = ref<Set<number>>(new Set())
const previewId = ref<number | null>(null)
const allIds = ref<number[]>([])
const allBytes = ref(0)

/* ---------- 操作态 ---------- */
const starting = ref(false)
const applying = ref(false)
const confirmApply = ref(false)
const actionMessage = ref('')
const actionError = ref('')

/* ---------- 轮询 ---------- */

const running = computed(() => state.value?.status === 'running')
const counts = computed(() => report.value?.counts ?? null)
const integrity = computed(() => report.value?.integrity ?? null)
const selectedCount = computed(() => selected.value.size)
const selectedBytes = computed(() => {
  // 全选时用服务端汇总（列表只加载了前几页，前端加不全）
  if (allIds.value.length > 0 && selected.value.size === allIds.value.length) return allBytes.value
  return items.value.reduce(
    (sum, item) => (isLocalOnly(item) && selected.value.has(item.id) ? sum + (item.size ?? 0) : sum),
    0,
  )
})
const preview = computed<LocalOnlyItem | ReviewItem | null>(() => {
  if (previewId.value === null) return null
  // 两组都要能进右侧详情：本地独有看大图 + 拍摄信息，待确认看原因 + 云端路径。
  // 早先这里排除了 review 项，导致模板里的 isReview(preview) 分支是死代码，
  // 「待确认」栏右侧永远停在「选一项查看详情」。
  for (const item of items.value) {
    if (isReview(item)) {
      if (item.id === previewId.value) return item
    } else if (isLocalOnly(item) && item.id === previewId.value) {
      return item
    }
  }
  return null
})

/* ---------- 状态轮询 ---------- */
/**
 * 拉一次状态。返回「是否还要继续轮询」——这个返回值就是原来散在四处的
 * startPolling/stopPolling 调用。
 *
 * 注意错误分支返回 false：原来是 catch 里 stopPolling，语义是「拉不到就别空转了，
 * 等用户操作再触发」。这与其它弹窗「抖动继续重试」不同，是有意的——对比状态
 * 不拉也不会丢，而这里一旦后端异常，每秒弹一次错会把界面刷屏。
 */
async function refreshState(): Promise<boolean> {
  try {
    const res = await fetchCloudDiffState()
    state.value = res.state
    report.value = res.report
    if (res.state.status === 'running') return true
    // 报告换了（新一轮对比结束 / 首次打开恢复到上次结果）→ 重新拉当前分组
    if (res.report && res.report.runId !== loadedRunId.value) {
      loadedRunId.value = res.report.runId
      await loadGroup(group.value, true)
    }
    return false
  } catch (err) {
    actionError.value = err instanceof Error ? err.message : '无法获取对比状态'
    return false
  }
}

const polling = usePolling(refreshState, { interval: 1000 })

/* ---------- 列表加载 ---------- */
async function loadGroup(next: CloudDiffGroup, reset: boolean): Promise<void> {
  if (!report.value) return
  const runId = report.value.runId
  if (runId !== loadedRunId.value) loadedRunId.value = runId
  const offset = reset ? 0 : items.value.length
  const seq = ++itemsSeq
  loadingItems.value = true
  itemError.value = ''
  try {
    const res = await fetchCloudDiffItems(runId, next, { offset, limit: 100 })
    if (seq !== itemsSeq) return
    items.value = reset ? res.items : [...items.value, ...res.items]
    total.value = res.total
    if (reset) {
      previewId.value = null
      // 默认选中第一条，右侧预览不至于空白
      if (next === 'localOnly' && res.items.length > 0 && isLocalOnly(res.items[0])) {
        previewId.value = res.items[0].id
      } else if (next === 'review') {
        // 待确认组优先落「本地还有副本」的那条：没有本地文件的行看不了图，只能看文字
        const first = res.items.find((item) => isReview(item) && item.id !== null)
        if (first && isReview(first)) previewId.value = first.id
      }
    }
  } catch (err) {
    if (seq !== itemsSeq) return
    itemError.value = err instanceof Error ? err.message : '加载失败'
  } finally {
    if (seq === itemsSeq) loadingItems.value = false
  }
}

function switchGroup(next: CloudDiffGroup): void {
  if (group.value === next && items.value.length > 0) return
  group.value = next
  items.value = []
  total.value = 0
  void loadGroup(next, true)
}

function loadMore(): void {
  if (loadingItems.value || items.value.length >= total.value) return
  void loadGroup(group.value, false)
}

/**
 * 待确认组点行 → 右侧显示详情（原因 / 说明 / 云端路径）。
 *
 * 刻意不复用 toggle()：这一组不允许勾选清理，点行只是「看」。
 */
function focusReview(item: ReviewItem): void {
  if (item.id === null) return
  previewId.value = item.id
}

/* ---------- 选择 ---------- */
function toggle(item: LocalOnlyItem): void {
  const next = new Set(selected.value)
  if (next.has(item.id)) next.delete(item.id)
  else next.add(item.id)
  selected.value = next
  previewId.value = item.id
  confirmApply.value = false
}

async function toggleSelectAll(): Promise<void> {
  if (!report.value) return
  actionError.value = ''
  try {
    if (allIds.value.length === 0 || selected.value.size !== allIds.value.length) {
      const res = await fetchCloudDiffIds(report.value.runId, 'localOnly')
      allIds.value = res.ids
      allBytes.value = res.bytes ?? 0
      selected.value = new Set(res.ids)
    } else {
      selected.value = new Set()
    }
    confirmApply.value = false
  } catch (err) {
    actionError.value = err instanceof Error ? err.message : '获取可清理清单失败'
  }
}

/* ---------- 动作 ---------- */
async function startCompare(): Promise<void> {
  starting.value = true
  actionError.value = ''
  actionMessage.value = ''
  try {
    await startCloudDiff()
    // 先清空旧列表，等新报告生成后自动重拉
    loadedRunId.value = ''
    items.value = []
    total.value = 0
    selected.value = new Set()
    // 先同步拉一次（拿到 running 后才起轮询），start 里的立即执行会再拉一次，
    // 两次请求间隔很短但都是幂等读，换来的是一条直线：启动动作 → 立刻有反馈
    if (await refreshState()) polling.start()
  } catch (err) {
    actionError.value = err instanceof Error ? err.message : '无法启动对比'
  } finally {
    starting.value = false
  }
}

async function cancelCompare(): Promise<void> {
  actionError.value = ''
  try {
    await cancelCloudDiff()
    if (await refreshState()) polling.start()
  } catch (err) {
    actionError.value = err instanceof Error ? err.message : '取消失败'
  }
}

async function confirmClean(): Promise<void> {
  if (!report.value || selected.value.size === 0) return
  applying.value = true
  actionError.value = ''
  try {
    const res = await applyCloudDiff(report.value.runId, [...selected.value])
    const parts = [`已删除 ${res.deleted} 项`]
    if (res.skipped > 0) parts.push(`${res.skipped} 项因文件已变化跳过`)
    if (res.failed.length > 0) parts.push(`${res.failed.length} 项未能删除（可能被占用）`)
    actionMessage.value = parts.join('，')
    selected.value = new Set()
    allIds.value = []
    allBytes.value = 0
    confirmApply.value = false
    await refreshState()
    await loadGroup('localOnly', true)
    // 只通知宿主「库内容变了」：照片墙与顶栏统计该不该重算、怎么重算属于宿主的事。
    // 窗口自己再调一遍 store，会和宿主的刷新撞成两份重复请求。
    emit('changed')
  } catch (err) {
    actionError.value = err instanceof Error ? err.message : '清理失败'
    confirmApply.value = false
  } finally {
    applying.value = false
  }
}

function viewInWall(id: number | null): void {
  if (id === null) return
  // 新标签页打开详情：不打断设置中心的上下文，回来还能继续看对比结果
  window.open(`${location.pathname}#/photo/${id}`, '_blank', 'noopener')
}

onMounted(() => {
  void refreshState().then((running) => {
    if (running) polling.start()
  })
})
</script>

<template>
  <ModalShell :z="Z.modal" name="cloud-diff" @close="emit('close')">
    <section class="cd-window" role="dialog" aria-modal="true" aria-label="云端对齐检查">
      <!-- 标题 -->
      <header class="cd-head">
        <div class="cd-title-wrap">
          <h2>云端对齐检查</h2>
          <p class="cd-sub">只清理本地 icloud 目录，不会改动 iCloud 云端</p>
        </div>
        <span class="cd-lib" :title="`当前相册：${libraryName}`">
          <span class="cd-lib-dot" aria-hidden="true" />
          <span class="cd-lib-name">{{ libraryName }}</span>
        </span>
        <button class="cd-close" type="button" title="关闭" @click="emit('close')">✕</button>
      </header>

      <!-- 状态条 -->
      <div class="cd-status" :class="{ warn: state?.status === 'error', run: running }">
        <template v-if="running">
          <span class="cd-spinner" aria-hidden="true" />
          <span>
            <b>{{ state?.message || '正在对比…' }}</b>
            <span v-if="state?.phase === 'listing' && state.cloudFiles > 0"
              >（云端 {{ state.cloudFiles }} 项）</span
            >
          </span>
          <button class="cd-link" type="button" @click="cancelCompare">取消</button>
          <!-- 长任务进度只在可关闭的窗口里：说清楚「关掉不等于取消」，否则用户会以为点 ✕ 就停了 -->
          <span class="cd-muted">关闭窗口不会中断，重新打开可接着看</span>
        </template>
        <template v-else-if="state?.status === 'error'">
          <span>⚠︎</span>
          <span
            ><b>{{ state?.message }}</b></span
          >
        </template>
        <template v-else-if="report">
          <span>上次对比 {{ formatTime(report.createdAt) }}</span>
          <span v-if="report.counts.localFiles">
            · 本地 {{ report.counts.localFiles }} 个文件 / 云端 {{ report.counts.cloudFiles }} 项
          </span>
          <span v-if="integrity && !integrity.ok" class="cd-bad">· 结果不可信，禁止清理</span>
          <span v-else class="cd-good">· 结果可用</span>
        </template>
        <template v-else>
          <span>还没有对比结果。点右侧「开始对比」会先校准本地索引，再读取云端清单。</span>
        </template>
      </div>

      <!-- ============ 对比视图 ============ -->
      <CloudDiffSummaryPanel
        :counts="counts"
        :integrity="integrity"
        :group="group"
        @switch-group="switchGroup"
      />

      <div class="cd-body">
        <!-- 列表 -->
        <CloudDiffList
          :report-exists="!!report"
          :active="active"
          :group="group"
          :items="items"
          :selected="selected"
          :selected-count="selectedCount"
          :total="total"
          :loading-items="loadingItems"
          :item-error="itemError"
          @toggle-select-all="toggleSelectAll"
          @toggle="toggle"
          @focus-review="focusReview"
          @view-in-wall="viewInWall"
          @load-more="loadMore"
        />

        <!-- 右侧预览 -->
        <CloudDiffPreview :preview="preview" :group="group" />
      </div>

      <!-- 底部操作条 -->
      <CloudDiffFooter
        :action-message="actionMessage"
        :action-error="actionError"
        :active="active"
        :group="group"
        :total="total"
        :selected-count="selectedCount"
        :selected-bytes="selectedBytes"
        :running="running"
        :starting="starting"
        :report-exists="!!report"
        :integrity-ok="!!integrity?.ok"
        @start-compare="startCompare"
        @toggle-select-all="toggleSelectAll"
        @request-confirm="confirmApply = true"
      />

      <!-- 清理确认 -->
      <ModalShell v-if="confirmApply" :z="Z.nested" name="cloud-diff-confirm" @close="confirmApply = false">
        <div class="cd-confirm" role="dialog" aria-modal="true">
          <h3>删除 {{ selectedCount }} 项本地副本？</h3>
          <p>
            删除只作用于本地 icloud 目录，不会改动 iCloud 云端。标有「疑似 iCloudPD
            判断缺陷造成的重复下载」备注的项，云端仍保留同名原文件；其余所选项目在云端已不存在。
          </p>
          <dl class="cd-facts">
            <div>
              <dt>删除项</dt>
              <dd>{{ selectedCount }} 项</dd>
            </div>
            <div>
              <dt>合计体积</dt>
              <dd>约 {{ formatBytes(selectedBytes) }}</dd>
            </div>
            <div>
              <dt>删除范围</dt>
              <dd>本地 icloud 目录</dd>
            </div>
            <div>
              <dt>iCloud 云端</dt>
              <dd>不受影响</dd>
            </div>
          </dl>
          <p class="cd-hint cd-danger-note">
            删除后不可恢复，也不会进入系统回收站——删的是<b>本机</b> icloud 目录里的这一份；如果是标有「疑似
            iCloudPD 判断缺陷造成的重复下载」备注的项，云端原文件仍保留。确认这些本地副本确实不再需要再继续。
          </p>
          <div class="cd-confirm-btns">
            <button class="ui-btn" type="button" :disabled="applying" @click="confirmApply = false">
              取消
            </button>
            <button class="ui-btn ui-btn-danger" type="button" :disabled="applying" @click="confirmClean">
              {{ applying ? '正在删除…' : '确认删除' }}
            </button>
          </div>
        </div>
      </ModalShell>
    </section>
  </ModalShell>
</template>

<style scoped>
.cd-window {
  width: min(1040px, 96vw);
  height: min(760px, 94vh);
  background: var(--bg-panel);
  border-radius: 14px;
  box-shadow: 0 20px 60px rgb(0 0 0 / 22%);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border: 1px solid var(--border-card);
}

.cd-head {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  padding: 18px 22px 14px;
  border-bottom: 1px solid var(--border-card);
  flex-shrink: 0;
}
.cd-title-wrap h2 {
  margin: 0;
  font-size: 15px;
  font-weight: 700;
}
.cd-sub {
  margin: 3px 0 0;
  font-size: 12px;
  color: var(--text-2);
}
/* 当前库 chip：透明底 + 描边 + 主题色圆点。
   早先用的是 bg-field 灰底 + 次文字色 + ◉ 字符，容易被读成「设备离线」——
   它是「这是哪个库」的标识，不是状态，所以不做成灰控件。 */
.cd-lib {
  margin-left: auto;
  height: 24px;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 240px;
  padding: 0 10px 0 9px;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: transparent;
  color: var(--text-1);
  font-size: 12px;
  white-space: nowrap;
}
.cd-lib-dot {
  flex: 0 0 auto;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--accent);
}
.cd-lib-name {
  overflow: hidden;
  text-overflow: ellipsis;
}
.cd-close {
  width: 28px;
  height: 28px;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--text-2);
  cursor: pointer;
  font-size: 13px;
}
.cd-close:hover {
  background: var(--bg-hover);
}
.cd-close:focus-visible {
  outline: 2px solid var(--accent-strong);
  outline-offset: 2px;
}

.cd-status {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  padding: 9px 22px;
  font-size: 12px;
  color: var(--text-2);
  background: var(--surface-soft);
  border-bottom: 1px solid var(--border-card);
  flex-shrink: 0;
}
.cd-status b {
  color: var(--text-1);
  font-weight: 600;
}
.cd-status.warn {
  background: var(--warn-soft);
  color: var(--warn);
}
.cd-status.warn b {
  color: var(--warn);
}
.cd-status.run {
  background: color-mix(in srgb, var(--accent-strong) 5%, var(--bg-panel));
}
.cd-good {
  color: var(--ok);
}
.cd-bad {
  color: var(--danger);
}
.cd-muted {
  color: var(--text-3);
}
.cd-spinner {
  width: 12px;
  height: 12px;
  border: 2px solid var(--border);
  border-top-color: var(--accent);
  border-radius: 50%;
  animation: cd-spin 0.8s linear infinite;
  flex-shrink: 0;
}
@keyframes cd-spin {
  to {
    transform: rotate(360deg);
  }
}
.cd-link {
  border: none;
  background: none;
  font: inherit;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--accent);
  cursor: pointer;
  padding: 4px 6px;
  border-radius: 6px;
}
.cd-link:hover {
  background: var(--accent-soft);
}
.cd-link:focus-visible {
  outline: 2px solid var(--accent-strong);
  outline-offset: 2px;
}

.cd-body {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: 1.5fr 1fr;
}
.cd-hint {
  margin: auto 0 0;
  padding: 8px 10px;
  border: 1px solid var(--border-soft);
  border-radius: 8px;
  background: var(--surface-soft);
  font-size: 11px;
  color: var(--text-2);
  line-height: 1.55;
}

.cd-confirm {
  width: min(420px, 100%);
  background: var(--bg-panel);
  border: 1px solid var(--border-card);
  border-radius: 14px;
  padding: 20px 20px 16px;
  box-shadow: 0 20px 60px rgb(0 0 0 / 22%);
}
.cd-confirm h3 {
  margin: 0 0 6px;
  font-size: 14px;
  font-weight: 700;
}
.cd-confirm > p {
  margin: 0 0 12px;
  font-size: 11.5px;
  line-height: 1.6;
  color: var(--text-2);
}
.cd-confirm > p.cd-danger-note {
  color: var(--danger);
  font-weight: 500;
}
.cd-facts {
  margin: 0 0 12px;
  padding: 10px 12px;
  background: var(--surface-soft);
  border: 1px solid var(--border-soft);
  border-radius: 10px;
  font-size: 11.5px;
}
.cd-facts div {
  display: flex;
  justify-content: space-between;
  padding: 3px 0;
}
.cd-facts dt {
  color: var(--text-2);
}
.cd-facts dd {
  margin: 0;
  color: var(--text-1);
}
.cd-confirm-btns {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 12px;
}

@media (max-width: 860px) {
  .cd-body {
    grid-template-columns: 1fr;
  }
}

@media (max-width: 640px) {
  .cd-head,
  .cd-status {
    padding-left: 14px;
    padding-right: 14px;
  }
  .cd-lib {
    max-width: 150px;
  }
}

@media (prefers-reduced-motion: reduce) {
  .cd-spinner {
    animation: none;
  }
}
</style>
