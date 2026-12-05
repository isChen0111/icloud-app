<script setup lang="ts">
/**
 * CloudDiffDialog —— 云端对齐检查窗口
 *
 * 单向语义：云端是事实源，本窗口**只清理本地 icloud/ 下的副本**，不写云端。
 * 三组列表：
 *   - 云端独有：只读（本地没有原图，物理上无法预览）
 *   - 本地独有：可勾选 → 移入应用内回收区（可恢复）
 *   - 待确认：只读 + 原因 + 「在新标签页查看」，由用户去照片墙人工处理
 *
 * 为什么列表分页而不是一次性渲染：差异可能有几千条，一次性塞进 DOM 会卡死；
 * 选中集用 Set 跨页保存，全选走 `/ids` 接口一次拿全，不靠前端逐页拼。
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import {
  applyCloudDiff,
  cancelCloudDiff,
  fetchCloudDiffIds,
  fetchCloudDiffItems,
  fetchCloudDiffState,
  fetchTrash,
  purgeTrash,
  restoreTrash,
  startCloudDiff,
  thumbUrl,
} from '../api/client'
import type {
  CloudDiffGroup,
  CloudDiffState,
  CloudDiffSummary,
  CloudOnlyItem,
  LocalOnlyItem,
  ReviewItem,
  TrashBatchSummary,
} from '../types'

const props = defineProps<{ libraryId: number; libraryName: string; active: boolean }>()
const emit = defineEmits<{ close: []; changed: [] }>()

type DiffItem = CloudOnlyItem | LocalOnlyItem | ReviewItem

/* ---------- 状态 ---------- */
const state = ref<CloudDiffState | null>(null)
const report = ref<CloudDiffSummary | null>(null)
const trashCount = ref(0)
const trashBytes = ref(0)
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

/* ---------- 回收区 ---------- */
const view = ref<'diff' | 'trash'>('diff')
const batches = ref<TrashBatchSummary[]>([])
const loadingTrash = ref(false)
const trashBusy = ref('') // 'restore:<id>' | 'purge:<id>' | 'purge:all'
const purgeTarget = ref<string | null>(null) // null=未弹确认；''=清空全部；其它=批次 id

/* ---------- 轮询 ---------- */
let pollTimer: number | undefined

const running = computed(() => state.value?.status === 'running')
const counts = computed(() => report.value?.counts ?? null)
const integrity = computed(() => report.value?.integrity ?? null)
const isLocalGroup = computed(() => group.value === 'localOnly')
const selectedCount = computed(() => selected.value.size)
const selectedBytes = computed(() => {
  // 全选时用服务端汇总（列表只加载了前几页，前端加不全）
  if (allIds.value.length > 0 && selected.value.size === allIds.value.length) return allBytes.value
  return items.value.reduce(
    (sum, item) => (isLocalOnly(item) && selected.value.has(item.id) ? sum + (item.size ?? 0) : sum),
    0,
  )
})
const cloudRows = computed<CloudOnlyItem[]>(() =>
  group.value === 'cloudOnly' ? (items.value as CloudOnlyItem[]) : [],
)
const localRows = computed<LocalOnlyItem[]>(() =>
  group.value === 'localOnly' ? (items.value as LocalOnlyItem[]) : [],
)
const reviewRows = computed<ReviewItem[]>(() =>
  group.value === 'review' ? (items.value as ReviewItem[]) : [],
)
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

function isReview(item: DiffItem): item is ReviewItem {
  return 'reason' in item
}
function isLocalOnly(item: DiffItem): item is LocalOnlyItem {
  return 'dateTaken' in item
}

function formatBytes(bytes: number): string {
  if (!bytes) return '0 B'
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`
}

function formatTime(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return d.toLocaleString('zh-CN', { hour12: false })
}

function reasonLabel(reason: ReviewItem['reason']): string {
  if (reason === 'dir-drift') return '目录漂移'
  if (reason === 'duplicate') return '同名多份'
  return '实况缺件'
}

/* ---------- 状态轮询 ---------- */
async function refreshState(): Promise<void> {
  try {
    const res = await fetchCloudDiffState()
    state.value = res.state
    report.value = res.report
    trashCount.value = res.trash.batches
    trashBytes.value = res.trash.bytes
    if (res.state.status === 'running') startPolling()
    else {
      stopPolling()
      // 报告换了（新一轮对比结束 / 首次打开恢复到上次结果）→ 重新拉当前分组
      if (res.report && res.report.runId !== loadedRunId.value) {
        loadedRunId.value = res.report.runId
        await loadGroup(group.value, true)
      }
    }
  } catch (err) {
    actionError.value = err instanceof Error ? err.message : '无法获取对比状态'
    stopPolling()
  }
}

function startPolling(): void {
  stopPolling()
  pollTimer = window.setInterval(() => void refreshState(), 1000)
}

function stopPolling(): void {
  if (pollTimer !== undefined) {
    window.clearInterval(pollTimer)
    pollTimer = undefined
  }
}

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

function onListScroll(e: Event): void {
  const el = e.target as HTMLElement
  // 距底 160px 内自动续载（分页 100 条，滚动体验接近连续）
  if (el.scrollTop + el.clientHeight >= el.scrollHeight - 160) loadMore()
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
    await refreshState()
    startPolling()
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
    await refreshState()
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
    const parts = [`已移入回收区 ${res.moved} 项`]
    if (res.skipped > 0) parts.push(`${res.skipped} 项因文件已变化跳过`)
    if (res.failed.length > 0) parts.push(`${res.failed.length} 项失败（可能被占用）`)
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

async function openTrash(): Promise<void> {
  view.value = 'trash'
  loadingTrash.value = true
  actionError.value = ''
  try {
    const res = await fetchTrash()
    batches.value = res.batches
  } catch (err) {
    actionError.value = err instanceof Error ? err.message : '加载回收区失败'
  } finally {
    loadingTrash.value = false
  }
}

async function doRestore(batchId: string): Promise<void> {
  trashBusy.value = `restore:${batchId}`
  actionError.value = ''
  actionMessage.value = ''
  try {
    const res = await restoreTrash(batchId)
    actionMessage.value = res.restored > 0 ? `已恢复 ${res.restored} 项，正在重新入库` : '没有可恢复的项'
    const list = await fetchTrash()
    batches.value = list.batches
    trashCount.value = list.batches.length
    trashBytes.value = list.bytes
    emit('changed')
  } catch (err) {
    actionError.value = err instanceof Error ? err.message : '恢复失败'
  } finally {
    trashBusy.value = ''
  }
}

async function doPurge(batchId: string): Promise<void> {
  trashBusy.value = `purge:${batchId}`
  actionError.value = ''
  try {
    await purgeTrash(batchId || undefined)
    const list = await fetchTrash()
    batches.value = list.batches
    trashCount.value = list.batches.length
    trashBytes.value = list.bytes
    purgeTarget.value = null
    actionMessage.value = batchId ? '批次已彻底删除' : '回收区已清空'
  } catch (err) {
    actionError.value = err instanceof Error ? err.message : '删除失败'
  } finally {
    trashBusy.value = ''
  }
}

function viewInWall(id: number | null): void {
  if (id === null) return
  // 新标签页打开详情：不打断设置中心的上下文，回来还能继续看对比结果
  window.open(`${location.pathname}#/photo/${id}`, '_blank', 'noopener')
}

onMounted(() => {
  void refreshState()
})
onBeforeUnmount(() => stopPolling())
</script>

<template>
  <div class="cd-overlay" role="dialog" aria-modal="true" aria-label="云端对齐检查" @click.self="emit('close')">
    <section class="cd-window">
      <!-- 标题 -->
      <header class="cd-head">
        <div class="cd-title-wrap">
          <h2>{{ view === 'trash' ? '回收区' : '云端对齐检查' }}</h2>
          <p class="cd-sub">
            {{
              view === 'trash'
                ? '从本地 icloud 目录移出的副本 · 永久保留，手动清空'
                : '只清理本地 icloud 目录，不会改动 iCloud 云端'
            }}
          </p>
        </div>
        <span class="cd-lib">◉ {{ libraryName }}</span>
        <button class="cd-close" type="button" title="关闭" @click="emit('close')">✕</button>
      </header>

      <!-- 状态条 -->
      <div class="cd-status" :class="{ warn: state?.status === 'error', run: running }">
        <template v-if="running">
          <span class="cd-spinner" aria-hidden="true" />
          <span>
            <b>{{ state?.message || '正在对比…' }}</b>
            <span v-if="state?.phase === 'listing' && state.cloudFiles > 0">（云端 {{ state.cloudFiles }} 项）</span>
          </span>
          <button class="cd-link" type="button" @click="cancelCompare">取消</button>
          <!-- 长任务进度只在可关闭的窗口里：说清楚「关掉不等于取消」，否则用户会以为点 ✕ 就停了 -->
          <span class="cd-muted">关闭窗口不会中断，重新打开可接着看</span>
        </template>
        <template v-else-if="state?.status === 'error'">
          <span>⚠︎</span>
          <span><b>{{ state?.message }}</b></span>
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
      <template v-if="view === 'diff'">
        <!-- 不可信原因（逐条，不折叠：这正是用户需要判断的信息） -->
        <div v-if="integrity && !integrity.ok" class="cd-integrity">
          <p>本次清单没有通过完整性检查，结果仅供参考：</p>
          <ul>
            <li v-for="reason in integrity.reasons" :key="reason">{{ reason }}</li>
          </ul>
        </div>

        <!-- 摘要 -->
        <div class="cd-summary">
          <div class="cd-cell">
            <span class="k">两侧一致</span>
            <span class="v">{{ counts?.matched ?? '—' }}</span>
            <span class="n">已配对，不处理</span>
          </div>
          <button class="cd-cell click cloud" :class="{ on: group === 'cloudOnly' }" type="button" @click="switchGroup('cloudOnly')">
            <span class="k">云端独有</span>
            <span class="v">{{ counts?.cloudOnly ?? '—' }}</span>
            <span class="n">本地没有，仅展示</span>
          </button>
          <button class="cd-cell click local" :class="{ on: group === 'localOnly' }" type="button" @click="switchGroup('localOnly')">
            <span class="k">本地独有</span>
            <span class="v">{{ counts?.localOnly ?? '—' }}</span>
            <span class="n">云端已删除，可清理</span>
          </button>
          <button class="cd-cell click review" :class="{ on: group === 'review' }" type="button" @click="switchGroup('review')">
            <span class="k">待人工确认</span>
            <span class="v">{{ counts?.review ?? '—' }}</span>
            <span class="n">目录漂移 / 同名多份 / 实况缺件</span>
          </button>
        </div>

        <!-- 分组 tab -->
        <div class="cd-tabs">
          <button type="button" class="cd-tab" :class="{ on: group === 'cloudOnly' }" @click="switchGroup('cloudOnly')">
            云端独有<span class="count">{{ counts?.cloudOnly ?? 0 }}</span>
          </button>
          <button type="button" class="cd-tab" :class="{ on: group === 'localOnly' }" @click="switchGroup('localOnly')">
            本地独有<span class="count">{{ counts?.localOnly ?? 0 }}</span>
          </button>
          <button type="button" class="cd-tab" :class="{ on: group === 'review' }" @click="switchGroup('review')">
            待人工确认<span class="count">{{ counts?.review ?? 0 }}</span>
          </button>
          <div class="cd-tabs-right">
            <button class="cd-link" type="button" @click="openTrash">
              回收区 {{ trashCount }} 批{{ trashBytes ? ` · ${formatBytes(trashBytes)}` : '' }} →
            </button>
          </div>
        </div>

        <div class="cd-body">
          <!-- 列表 -->
          <div class="cd-list">
            <div class="cd-list-head">
              <span v-if="group === 'localOnly'" class="cd-check" :class="{ on: selectedCount > 0 && selectedCount === total }" @click="toggleSelectAll" />
              <span v-else class="cd-check ghost" />
              <span>{{ group === 'cloudOnly' ? '云端路径' : group === 'localOnly' ? '文件名 / 相对路径' : '文件 / 原因' }}</span>
              <span class="cd-list-meta">{{ group === 'cloudOnly' ? '类型 · 日期' : group === 'localOnly' ? '拍摄时间 · 大小' : '说明' }}</span>
            </div>

            <div class="cd-scroll" @scroll="onListScroll">
              <div v-if="!report" class="cd-empty">
                还没有结果。{{ active ? '点右上角「开始对比」' : '请先切换到该照片库' }}
              </div>
              <div v-else-if="items.length === 0 && !loadingItems" class="cd-empty">
                {{ group === 'cloudOnly' ? '没有云端独有的项' : group === 'localOnly' ? '没有可清理的本地副本' : '没有需要人工确认的项' }}
              </div>

              <!-- 云端独有：只读 -->
              <template v-if="group === 'cloudOnly'">
                <div v-for="item in cloudRows" :key="item.path" class="cd-row">
                  <span class="cd-check ghost" />
                  <div class="cd-thumb cloud" aria-hidden="true">
                    <svg viewBox="0 0 24 24" width="20" height="20" fill="none">
                      <path d="M7 18h10a4 4 0 0 0 .6-7.96A6 6 0 0 0 6.1 9.4 4.3 4.3 0 0 0 7 18Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" />
                    </svg>
                  </div>
                  <div class="cd-meta">
                    <div class="cd-name">{{ item.filename }}</div>
                    <div class="cd-path">{{ item.path }}</div>
                  </div>
                  <span class="cd-tag">{{ item.kind === 'video' ? '视频' : '照片' }}</span>
                  <span class="cd-tag date">{{ item.dirDate ?? '日期未知' }}</span>
                </div>
              </template>

              <!-- 本地独有：可勾选 -->
              <template v-else-if="group === 'localOnly'">
                <div
                  v-for="item in localRows"
                  :key="item.id"
                  class="cd-row selectable"
                  :class="{ sel: selected.has(item.id) }"
                  @click="toggle(item)"
                >
                  <span class="cd-check" :class="{ on: selected.has(item.id) }" />
                  <div class="cd-thumb">
                    <img :src="thumbUrl(item.id, 'grid', item.mtime ?? 0)" alt="" loading="lazy" />
                  </div>
                  <div class="cd-meta">
                    <div class="cd-name">{{ item.filename }}</div>
                    <div class="cd-path">{{ item.path }}</div>
                  </div>
                  <span v-if="item.type === 'live'" class="cd-tag live">实况</span>
                  <span v-else-if="item.type === 'video'" class="cd-tag">视频</span>
                  <span class="cd-tag date">
                    {{ item.dateTaken.slice(0, 10) }}<template v-if="item.size"> · {{ formatBytes(item.size) }}</template>
                  </span>
                </div>
              </template>

              <!-- 待确认：只读 + 原因 -->
              <template v-else>
                <div
                  v-for="item in reviewRows"
                  :key="`${item.reason}:${item.path}`"
                  class="cd-row"
                  :class="{ selectable: item.id !== null }"
                  @click="focusReview(item)"
                >
                  <span class="cd-check ghost" />
                  <div v-if="item.id !== null" class="cd-thumb">
                    <img :src="thumbUrl(item.id, 'grid', 0)" alt="" loading="lazy" />
                  </div>
                  <div v-else class="cd-thumb cloud" aria-hidden="true">?</div>
                  <div class="cd-meta">
                    <div class="cd-name">{{ item.filename }}</div>
                    <div class="cd-path">{{ item.path }}</div>
                    <div class="cd-note">{{ item.note }}</div>
                  </div>
                  <span class="cd-tag warn">{{ reasonLabel(item.reason) }}</span>
                  <button v-if="item.id !== null" class="cd-link" type="button" @click="viewInWall(item.id)">查看</button>
                </div>
              </template>

              <div v-if="loadingItems" class="cd-loading">加载中…</div>
              <button
                v-else-if="items.length > 0 && items.length < total"
                class="cd-more"
                type="button"
                @click="loadMore"
              >
                加载更多（已显示 {{ items.length }} / {{ total }}）
              </button>
              <p v-if="itemError" class="cd-err">{{ itemError }}</p>
            </div>
          </div>

          <!-- 右侧预览 -->
          <aside class="cd-preview">
            <template v-if="preview && isLocalOnly(preview)">
              <div class="cd-big">
                <img :src="thumbUrl(preview.id, 'detail', preview.mtime ?? 0)" alt="" />
              </div>
              <div class="cd-preview-title">{{ preview.filename }}</div>
              <dl class="cd-kv">
                <dt>拍摄</dt><dd>{{ formatTime(preview.dateTaken) }}</dd>
                <dt>类型</dt><dd>{{ preview.type === 'live' ? '实况照片（含配对视频）' : preview.type === 'video' ? '视频' : '照片' }}</dd>
                <dt>大小</dt><dd>{{ preview.size ? formatBytes(preview.size) : '未知' }}</dd>
                <dt>路径</dt><dd class="break">{{ preview.path }}</dd>
                <dt>状态</dt><dd>云端已无此项</dd>
              </dl>
              <p class="cd-hint">勾选后点右下角「清理所选」，文件会移入库内回收区，可恢复。iCloud 云端不受影响。</p>
            </template>
            <template v-else-if="preview && isReview(preview)">
              <div v-if="preview.id !== null" class="cd-big">
                <img :src="thumbUrl(preview.id, 'detail', 0)" alt="" />
              </div>
              <div class="cd-preview-title">{{ preview.filename }}</div>
              <dl class="cd-kv">
                <dt>原因</dt><dd>{{ reasonLabel(preview.reason) }}</dd>
                <dt>说明</dt><dd>{{ preview.note }}</dd>
                <dt>路径</dt><dd class="break">{{ preview.path }}</dd>
                <dt v-if="preview.cloudPath">云端</dt><dd v-if="preview.cloudPath" class="break">{{ preview.cloudPath }}</dd>
              </dl>
              <p class="cd-hint">这一组不提供自动清理。确认无误后到照片墙手动删除，避免误删还在云端的照片。</p>
            </template>
            <template v-else-if="group === 'cloudOnly'">
              <div class="cd-big placeholder">
                <svg viewBox="0 0 24 24" width="40" height="40" fill="none">
                  <path d="M7 18h10a4 4 0 0 0 .6-7.96A6 6 0 0 0 6.1 9.4 4.3 4.3 0 0 0 7 18Z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" />
                </svg>
                <span>本地没有原图，无法预览</span>
              </div>
              <p class="cd-hint">这些项只在云端存在，本窗口不提供下载。需要补下载时，请用设置页的同步按钮。</p>
            </template>
            <template v-else>
              <div class="cd-big placeholder"><span>选一项查看详情</span></div>
              <p class="cd-hint">左侧选中一条，这里会显示大图和文件信息。</p>
            </template>
          </aside>
        </div>

        <!-- 底部操作条 -->
        <footer class="cd-foot">
          <div class="cd-actions-msg">
            <span v-if="actionMessage" class="cd-good">{{ actionMessage }}</span>
            <span v-else-if="actionError" class="cd-bad">{{ actionError }}</span>
            <span v-else-if="!active" class="cd-muted">当前不是这个库，请先在设置中心切换过来再对比</span>
            <span v-else-if="group === 'localOnly' && total > 0" class="cd-muted">
              已选 <b>{{ selectedCount }}</b> 项<template v-if="selectedCount > 0"> · 约 {{ formatBytes(selectedBytes) }}</template>
            </span>
          </div>

          <button
            v-if="!running"
            class="cd-btn"
            type="button"
            :disabled="starting || !active"
            @click="startCompare"
          >
            {{ report ? '重新对比' : '开始对比' }}
          </button>

          <template v-if="group === 'localOnly' && !running">
            <button class="cd-btn" type="button" :disabled="selectedCount === 0" @click="toggleSelectAll">
              {{ selectedCount > 0 && selectedCount === total ? '取消全选' : `全选本组（${total}）` }}
            </button>
            <button
              class="cd-btn danger"
              type="button"
              :disabled="selectedCount === 0 || !integrity?.ok"
              :title="integrity?.ok ? '' : '结果不可信时禁止清理，请重新对比'"
              @click="confirmApply = true"
            >
              清理所选…
            </button>
          </template>
        </footer>
      </template>

      <!-- ============ 回收区视图 ============ -->
      <template v-else>
        <div class="cd-trash">
          <div class="cd-trash-head">
            <span>共 {{ batches.length }} 个批次 · {{ formatBytes(trashBytes) }}</span>
            <div class="spacer" />
            <button class="cd-btn" type="button" @click="view = 'diff'">← 返回对比结果</button>
            <button
              v-if="batches.length > 0"
              class="cd-btn danger"
              type="button"
              :disabled="trashBusy !== ''"
              @click="purgeTarget = ''"
            >
              清空回收区
            </button>
          </div>

          <div v-if="loadingTrash" class="cd-empty">正在加载…</div>
          <div v-else-if="batches.length === 0" class="cd-empty">回收区是空的。清理过的本地副本会保留在这里。</div>

          <div v-for="batch in batches" :key="batch.batchId" class="cd-batch">
            <div class="cd-batch-ico" aria-hidden="true">
              <svg viewBox="0 0 24 24" width="16" height="16" fill="none">
                <path d="M4 7h16M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2m2 0v12a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V7" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" />
              </svg>
            </div>
            <div class="cd-batch-meta">
              <div class="t">{{ formatTime(batch.createdAt) }} · {{ batch.count }} 项</div>
              <div class="s">
                约 {{ formatBytes(batch.bytes) }} · 来自云端对齐检查
                <template v-if="batch.partial"> · {{ batch.partial }} 项需人工处理</template>
              </div>
            </div>
            <div class="cd-batch-acts">
              <button class="cd-btn" type="button" :disabled="trashBusy !== ''" @click="doRestore(batch.batchId)">
                {{ trashBusy === `restore:${batch.batchId}` ? '恢复中…' : '恢复本批' }}
              </button>
              <button class="cd-btn danger" type="button" :disabled="trashBusy !== ''" @click="purgeTarget = batch.batchId">
                彻底删除
              </button>
            </div>
          </div>

          <div class="cd-warn-box">
            <span>⚠︎</span>
            <span>「彻底删除」不可恢复，且不进入系统回收站。确认云端确实不需要这些文件后再清空。</span>
          </div>
        </div>
      </template>

      <!-- 清理确认 -->
      <div v-if="confirmApply" class="cd-confirm-overlay" @click.self="confirmApply = false">
        <div class="cd-confirm" role="dialog" aria-modal="true">
          <h3>清理 {{ selectedCount }} 项本地副本？</h3>
          <p>这些文件在 iCloud 云端已不存在，只会移动本地 icloud 目录里的副本。</p>
          <dl class="cd-facts">
            <div><dt>清理项</dt><dd>{{ selectedCount }} 项</dd></div>
            <div><dt>合计体积</dt><dd>约 {{ formatBytes(selectedBytes) }}</dd></div>
            <div><dt>移入</dt><dd>回收区 · 可恢复</dd></div>
            <div><dt>iCloud 云端</dt><dd>不受影响</dd></div>
          </dl>
          <p class="cd-hint">清理后可在「回收区」恢复；回收区永久保留，只有手动清空才会真正删除。</p>
          <div class="cd-confirm-btns">
            <button class="cd-btn" type="button" :disabled="applying" @click="confirmApply = false">取消</button>
            <button class="cd-btn danger" type="button" :disabled="applying" @click="confirmClean">
              {{ applying ? '正在移动…' : '移入回收区' }}
            </button>
          </div>
        </div>
      </div>

      <!-- 彻底删除确认 -->
      <div v-if="purgeTarget !== null" class="cd-confirm-overlay" @click.self="purgeTarget = null">
        <div class="cd-confirm" role="dialog" aria-modal="true">
          <h3>{{ purgeTarget ? '彻底删除这个批次？' : '清空整个回收区？' }}</h3>
          <p>文件会从磁盘上永久删除，不进入系统回收站，也不可在应用内恢复。</p>
          <div class="cd-confirm-btns">
            <button class="cd-btn" type="button" @click="purgeTarget = null">取消</button>
            <button class="cd-btn danger" type="button" :disabled="trashBusy !== ''" @click="doPurge(purgeTarget ?? '')">
              彻底删除
            </button>
          </div>
        </div>
      </div>
    </section>
  </div>
</template>

<style scoped>
.cd-overlay {
  position: fixed;
  inset: 0;
  z-index: 130;
  background: rgba(0, 0, 0, 0.45);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
}
.cd-window {
  width: min(1040px, 96vw);
  height: min(760px, 94vh);
  background: var(--bg-panel);
  border-radius: 16px;
  box-shadow: 0 24px 70px rgba(0, 0, 0, 0.32);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border: 1px solid rgba(0, 0, 0, 0.06);
}

.cd-head {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  padding: 18px 22px 14px;
  border-bottom: 1px solid var(--border);
  flex-shrink: 0;
}
.cd-title-wrap h2 { margin: 0; font-size: 17px; }
.cd-sub { margin: 3px 0 0; font-size: 12px; color: var(--text-2); }
.cd-lib {
  margin-left: auto;
  height: 24px;
  display: inline-flex;
  align-items: center;
  padding: 0 10px;
  border-radius: 12px;
  background: var(--bg-field);
  color: var(--text-2);
  font-size: 12px;
  white-space: nowrap;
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
.cd-close:hover { background: var(--bg-hover); }

.cd-status {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 9px 22px;
  font-size: 12px;
  color: var(--text-2);
  background: var(--bg-meta);
  border-bottom: 1px solid var(--border);
  flex-shrink: 0;
}
.cd-status b { color: var(--text-1); font-weight: 600; }
.cd-status.warn { background: rgba(217, 119, 6, 0.1); color: #8a4c00; }
.cd-status.run { background: rgba(10, 132, 255, 0.08); }
.cd-good { color: var(--ok, #16a34a); }
.cd-bad { color: #dc2626; }
.cd-muted { color: var(--text-3); }
.cd-spinner {
  width: 12px;
  height: 12px;
  border: 2px solid var(--border);
  border-top-color: var(--accent, #0a84ff);
  border-radius: 50%;
  animation: cd-spin 0.8s linear infinite;
  flex-shrink: 0;
}
@keyframes cd-spin { to { transform: rotate(360deg); } }

.cd-integrity {
  margin: 12px 22px 0;
  padding: 10px 12px;
  border-radius: 10px;
  background: rgba(217, 119, 6, 0.1);
  color: #8a4c00;
  font-size: 12px;
}
.cd-integrity p { margin: 0 0 4px; font-weight: 600; }
.cd-integrity ul { margin: 0; padding-left: 18px; }

.cd-summary {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 10px;
  padding: 14px 22px;
  flex-shrink: 0;
}
.cd-cell {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--bg-panel);
  text-align: left;
  font: inherit;
  color: inherit;
}
.cd-cell.click { cursor: pointer; transition: border-color 0.15s, background 0.15s; }
.cd-cell.click:hover { background: var(--bg-hover); }
.cd-cell.on { border-color: var(--accent, #0a84ff); background: var(--bg-active); }
.cd-cell .k { font-size: 11px; color: var(--text-2); }
.cd-cell .v { font-size: 22px; font-weight: 600; }
.cd-cell .n { font-size: 11px; color: var(--text-3); }
.cd-cell.cloud .v { color: var(--accent, #0a84ff); }
.cd-cell.local .v { color: #dc2626; }
.cd-cell.review .v { color: #d97706; }

.cd-tabs {
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 0 22px;
  border-bottom: 1px solid var(--border);
  flex-shrink: 0;
}
.cd-tab {
  border: none;
  background: none;
  font: inherit;
  font-size: 13px;
  color: var(--text-2);
  padding: 9px 10px;
  border-bottom: 2px solid transparent;
  cursor: pointer;
}
.cd-tab.on { color: var(--text-1); font-weight: 600; border-bottom-color: var(--accent, #0a84ff); }
.cd-tab .count {
  display: inline-block;
  min-width: 18px;
  padding: 0 5px;
  margin-left: 5px;
  border-radius: 9px;
  background: var(--bg-field);
  font-size: 11px;
  font-weight: 500;
  color: var(--text-2);
}
.cd-tab.on .count { background: var(--bg-active); color: var(--accent, #0a84ff); }
.cd-tabs-right { margin-left: auto; }
.cd-link {
  border: none;
  background: none;
  font: inherit;
  font-size: 12px;
  color: var(--accent, #0a84ff);
  cursor: pointer;
  padding: 4px 6px;
  border-radius: 6px;
}
.cd-link:hover { background: var(--bg-hover); }

.cd-body {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: 1.5fr 1fr;
}

/* 高度约束链：.cd-window(定高) → .cd-body(flex:1 + min-height:0 + grid) → .cd-list(flex column)
   → .cd-scroll(flex:1 + overflow:auto)。grid/flex 子项的 min-height 默认是 auto，
   会被内容撑到内容高度，scroll 容器就永远算不出溢出、也就永远不出现滚动条，
   超出的行被 .cd-window 的 overflow:hidden 直接裁掉 —— 表现为「列表滚不动、下面还有项看不到」。
   三处 min-height:0 缺一不可，只写 .cd-scroll 那处不够。 */
.cd-list {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  border-right: 1px solid var(--border);
}
.cd-list-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 16px;
  font-size: 11px;
  color: var(--text-3);
  background: var(--bg-meta);
  border-bottom: 1px solid var(--border);
  flex-shrink: 0;
}
.cd-list-meta { margin-left: auto; }
.cd-scroll { flex: 1; min-height: 0; overflow: auto; overscroll-behavior: contain; }

.cd-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 16px;
  border-bottom: 1px solid rgba(0, 0, 0, 0.05);
}
.cd-row.selectable { cursor: pointer; }
.cd-row.selectable:hover { background: var(--bg-hover); }
.cd-row.sel { background: var(--bg-active); }

.cd-check {
  width: 16px;
  height: 16px;
  border-radius: 5px;
  border: 1.5px solid rgba(0, 0, 0, 0.25);
  background: var(--bg-panel);
  flex-shrink: 0;
  position: relative;
  cursor: pointer;
}
.cd-check.ghost { visibility: hidden; }
.cd-check.on { background: var(--accent, #0a84ff); border-color: var(--accent, #0a84ff); }
.cd-check.on::after {
  content: '';
  position: absolute;
  left: 4px;
  top: 1px;
  width: 5px;
  height: 9px;
  border-right: 1.6px solid #fff;
  border-bottom: 1.6px solid #fff;
  transform: rotate(40deg);
}

.cd-thumb {
  width: 46px;
  height: 46px;
  border-radius: 8px;
  background: var(--bg-field);
  flex-shrink: 0;
  overflow: hidden;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--text-3);
}
.cd-thumb img { width: 100%; height: 100%; object-fit: cover; display: block; }
.cd-thumb.cloud { background: var(--bg-meta); }

.cd-meta { min-width: 0; flex: 1; }
.cd-name {
  font-size: 13px;
  font-weight: 500;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.cd-path {
  font-size: 11px;
  color: var(--text-3);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  margin-top: 2px;
}
.cd-note { font-size: 11px; color: #8a4c00; margin-top: 2px; }

.cd-tag {
  flex-shrink: 0;
  padding: 1px 7px;
  border-radius: 9px;
  font-size: 10px;
  background: var(--bg-field);
  color: var(--text-2);
  white-space: nowrap;
}
.cd-tag.live { background: rgba(10, 132, 255, 0.12); color: var(--accent, #0a84ff); }
.cd-tag.warn { background: rgba(217, 119, 6, 0.12); color: #d97706; }
.cd-tag.date { color: var(--text-3); }

.cd-preview { padding: 14px; display: flex; flex-direction: column; gap: 10px; min-width: 0; overflow: auto; }
.cd-big {
  aspect-ratio: 4 / 3;
  border-radius: 10px;
  overflow: hidden;
  background: var(--bg-field);
  flex-shrink: 0;
}
.cd-big img { width: 100%; height: 100%; object-fit: contain; display: block; }
.cd-big.placeholder {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  color: var(--text-3);
  font-size: 12px;
}
.cd-preview-title { font-size: 13px; font-weight: 600; word-break: break-all; }
.cd-kv { display: grid; grid-template-columns: 58px 1fr; gap: 5px 10px; margin: 0; font-size: 11.5px; }
.cd-kv dt { color: var(--text-3); }
.cd-kv dd { margin: 0; color: var(--text-1); }
.cd-kv dd.break { word-break: break-all; }
.cd-hint {
  margin: auto 0 0;
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--bg-meta);
  font-size: 11px;
  color: var(--text-3);
  line-height: 1.5;
}

.cd-empty { padding: 48px 16px; text-align: center; color: var(--text-3); font-size: 13px; }
.cd-loading { padding: 12px; text-align: center; color: var(--text-3); font-size: 12px; }
.cd-more { display: block; margin: 10px auto; padding: 6px 16px; border: 1px solid var(--border); border-radius: 8px; background: var(--bg-panel); color: var(--text-1); font: inherit; font-size: 12px; cursor: pointer; }
.cd-more:hover { background: var(--bg-hover); }
.cd-err { margin: 10px 16px; font-size: 12px; color: #dc2626; }

.cd-foot {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 12px 22px;
  border-top: 1px solid var(--border);
  flex-shrink: 0;
}
.cd-actions-msg { flex: 1; font-size: 12px; color: var(--text-2); }
.cd-actions-msg b { color: var(--text-1); }
.cd-btn {
  height: 30px;
  padding: 0 14px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--bg-panel);
  color: var(--text-1);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}
.cd-btn:hover:not(:disabled) { background: var(--bg-hover); }
.cd-btn:disabled { opacity: 0.4; cursor: default; }
.cd-btn.danger { background: #dc2626; border-color: #dc2626; color: #fff; }
.cd-btn.danger:hover:not(:disabled) { background: #b91c1c; }

.cd-trash { flex: 1; overflow: auto; padding: 16px 22px; }
.cd-trash-head { display: flex; align-items: center; gap: 8px; font-size: 12px; color: var(--text-2); }
.cd-trash-head .spacer { flex: 1; }
.cd-batch {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 12px 14px;
  border: 1px solid var(--border);
  border-radius: 10px;
  margin-top: 10px;
}
.cd-batch-ico {
  width: 34px;
  height: 34px;
  border-radius: 9px;
  background: var(--bg-field);
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--text-2);
  flex-shrink: 0;
}
.cd-batch-meta { flex: 1; min-width: 0; }
.cd-batch-meta .t { font-size: 13px; font-weight: 500; }
.cd-batch-meta .s { font-size: 11px; color: var(--text-3); margin-top: 2px; }
.cd-batch-acts { display: flex; gap: 6px; }
.cd-warn-box {
  display: flex;
  gap: 8px;
  margin-top: 14px;
  padding: 10px 12px;
  border-radius: 9px;
  background: rgba(217, 119, 6, 0.1);
  color: #8a4c00;
  font-size: 11.5px;
}

.cd-confirm-overlay {
  position: absolute;
  inset: 0;
  z-index: 2;
  background: rgba(0, 0, 0, 0.35);
  display: flex;
  align-items: center;
  justify-content: center;
}
.cd-confirm {
  width: 420px;
  max-width: 92%;
  background: var(--bg-panel);
  border-radius: 14px;
  padding: 20px 22px 16px;
  box-shadow: 0 18px 50px rgba(0, 0, 0, 0.3);
}
.cd-confirm h3 { margin: 0 0 6px; font-size: 16px; }
.cd-confirm > p { margin: 0 0 12px; font-size: 12.5px; color: var(--text-2); }
.cd-facts { margin: 0 0 12px; padding: 10px 12px; background: var(--bg-meta); border-radius: 10px; font-size: 12px; }
.cd-facts div { display: flex; justify-content: space-between; padding: 3px 0; }
.cd-facts dt { color: var(--text-2); }
.cd-facts dd { margin: 0; color: var(--text-1); }
.cd-confirm-btns { display: flex; justify-content: flex-end; gap: 8px; margin-top: 12px; }

@media (max-width: 860px) {
  .cd-body { grid-template-columns: 1fr; }
  .cd-preview { display: none; }
  .cd-summary { grid-template-columns: repeat(2, 1fr); }
}
</style>
