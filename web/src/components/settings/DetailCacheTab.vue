<script setup lang="ts">
/**
 * 设置中心 · 详情大图缓存（2026-12-18 从库卡片折叠面板迁出）
 *
 * 为什么单独一页而不是继续挂在每个库卡片里：
 * `thumbs/detail` 确实按库分目录，但用户在这里要做的是「一眼看到所有库占了多少、
 * 哪个该清」，不是逐库展开一次再记住数字。库卡片已经有同步设置和运行日志，
 * 再挂缓存治理只会越拉越长。
 *
 * 数据口径：
 * - 统计与清理都显式带 `?lib=<id>`，不依赖「当前激活库」的 cookie 时序；
 * - 保留期仍是 `libraries.detail_cache_days`（按库生效），改完即时写库；
 * - 统计只在进入本页时跑一次（逐库 readdir + stat），不做轮询；
 * - 清理与删除照片共用 `assertIdle` 互斥：同步/导入/迁移在跑时后端回 409，
 *   这里就地显示原因，不排队、不重试。
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { cleanupDetailCache, fetchDetailCacheStats, updateLibraryConfig } from '../../api/client'
import { formatBytes } from '../../utils/format'
import type { LibraryInfo } from '../../types'

const libraries = defineModel<LibraryInfo[]>('libraries', { required: true })

type Row = {
  /** 首轮统计是否还在跑 */
  loading: boolean
  count: number
  bytes: number
  /** 服务端回的保留期（0 = 永不自动清理） */
  retainDays: number
  error: string
}

const rows = ref<Record<number, Row>>({})
/** 正在保存保留期或执行清理的库 id（同一时刻只允许一个，后端清理本身也是互斥的） */
const busyId = ref<number | null>(null)
/** 每库一行操作反馈 */
const msg = ref<Record<number, string>>({})
/** 成功提示自动消失：常驻会在行下多出一段文字，看起来像多了一行状态 */
const msgTimers = new Map<number, number>()

function flashMsg(id: number, text: string, ttl = 2400): void {
  msg.value = { ...msg.value, [id]: text }
  const prev = msgTimers.get(id)
  if (prev) window.clearTimeout(prev)
  msgTimers.set(
    id,
    window.setTimeout(() => {
      msg.value = { ...msg.value, [id]: '' }
      msgTimers.delete(id)
    }, ttl),
  )
}

function keepMsg(id: number, text: string): void {
  const prev = msgTimers.get(id)
  if (prev) {
    window.clearTimeout(prev)
    msgTimers.delete(id)
  }
  msg.value = { ...msg.value, [id]: text }
}

onBeforeUnmount(() => {
  for (const timer of msgTimers.values()) window.clearTimeout(timer)
  msgTimers.clear()
})

/** 保留期档位：不给任意输入，避免有人填 1 天再抱怨「每次打开详情都要等」 */
const RETAIN_OPTIONS: { days: number; label: string }[] = [
  { days: 30, label: '30 天' },
  { days: 90, label: '90 天' },
  { days: 180, label: '180 天' },
  { days: 365, label: '365 天' },
  { days: 0, label: '永不自动清理' },
]

function retainLabel(days: number): string {
  return days > 0 ? `${days} 天` : '永不自动清理'
}

/**
 * 逐库统计而不是 Promise.all：每个请求都会 readdir + 逐张 stat，
 * 库多时并发打满只会让磁盘更吵；设置页不是高频界面，串行完全够快。
 */
async function loadAll(): Promise<void> {
  for (const lib of libraries.value) {
    rows.value = {
      ...rows.value,
      [lib.id]: {
        loading: true,
        count: rows.value[lib.id]?.count ?? 0,
        bytes: rows.value[lib.id]?.bytes ?? 0,
        retainDays: rows.value[lib.id]?.retainDays ?? lib.detailCacheDays ?? 90,
        error: '',
      },
    }
    try {
      const stats = await fetchDetailCacheStats(lib.id)
      rows.value = {
        ...rows.value,
        [lib.id]: {
          loading: false,
          count: stats.count,
          bytes: stats.bytes,
          retainDays: stats.retainDays,
          error: '',
        },
      }
    } catch (err) {
      rows.value = {
        ...rows.value,
        [lib.id]: {
          loading: false,
          count: rows.value[lib.id]?.count ?? 0,
          bytes: rows.value[lib.id]?.bytes ?? 0,
          retainDays: rows.value[lib.id]?.retainDays ?? lib.detailCacheDays ?? 90,
          error: err instanceof Error ? err.message : String(err),
        },
      }
    }
  }
}

onMounted(() => void loadAll())

const totals = computed(() => {
  let count = 0
  let bytes = 0
  let loading = false
  for (const lib of libraries.value) {
    const row = rows.value[lib.id]
    if (!row) {
      loading = true
      continue
    }
    if (row.loading) loading = true
    if (!row.error) {
      count += row.count
      bytes += row.bytes
    }
  }
  return { count, bytes, loading }
})

async function saveRetainDays(lib: LibraryInfo, days: number): Promise<void> {
  if (busyId.value !== null) return
  busyId.value = lib.id
  msg.value = { ...msg.value, [lib.id]: '' }
  try {
    await updateLibraryConfig(lib.id, { detailCacheDays: days })
    const idx = libraries.value.findIndex((l) => l.id === lib.id)
    if (idx >= 0) libraries.value[idx] = { ...libraries.value[idx], detailCacheDays: days }
    const cur = rows.value[lib.id]
    if (cur) rows.value = { ...rows.value, [lib.id]: { ...cur, retainDays: days } }
    flashMsg(lib.id, days > 0 ? `已保存 · ${days} 天后自动清理` : '已保存 · 不再自动清理')
  } catch (err) {
    keepMsg(lib.id, err instanceof Error ? err.message : String(err))
  } finally {
    busyId.value = null
  }
}

/** 清理：永不自动清理档位时传 all=true（后端把窗口收到 1 天，今天打开过的仍保留） */
async function clean(lib: LibraryInfo): Promise<void> {
  if (busyId.value !== null) return
  const all = (rows.value[lib.id]?.retainDays ?? lib.detailCacheDays ?? 90) <= 0
  busyId.value = lib.id
  msg.value = { ...msg.value, [lib.id]: '' }
  try {
    const res = await cleanupDetailCache({ all }, lib.id)
    rows.value = {
      ...rows.value,
      [lib.id]: {
        loading: false,
        count: res.after.count,
        bytes: res.after.bytes,
        retainDays: res.after.retainDays,
        error: '',
      },
    }
    flashMsg(
      lib.id,
      res.removed > 0
        ? `已清理 ${res.removed} 张，释放 ${formatBytes(res.freedBytes)}`
        : all
          ? '没有可清理的图（今天打开过的会保留）'
          : `没有超过 ${res.retainDays} 天没打开过的图，不需要清理`,
      3400,
    )
  } catch (err) {
    keepMsg(lib.id, err instanceof Error ? err.message : String(err))
  } finally {
    busyId.value = null
  }
}
</script>

<template>
  <div class="settings-title">详情大图缓存</div>
  <div class="settings-sub">进过详情页才生成的大图快照（长边 2560 的 WebP）；照片墙小图不在这里。</div>

  <div class="dc-summary">
    <span class="dc-sum-k">合计占用</span>
    <span class="dc-sum-v">
      <template v-if="totals.loading">统计中…</template>
      <template v-else>
        {{ totals.count.toLocaleString('zh-CN') }} 张 · {{ formatBytes(totals.bytes) }}
      </template>
    </span>
    <span class="dc-sum-note">{{ libraries.length }} 个照片库</span>
    <button class="dc-refresh" type="button" :disabled="totals.loading" @click="loadAll">重新统计</button>
  </div>

  <p v-if="libraries.length === 0" class="dc-empty">还没有照片库。</p>

  <div v-else class="dc-table">
    <div class="dc-head" aria-hidden="true">
      <span>照片库</span>
      <span>当前占用</span>
      <span>保留期</span>
      <span>操作</span>
    </div>

    <div v-for="lib in libraries" :key="lib.id" class="dc-row">
      <span class="dc-name" :title="lib.name">{{ lib.name }}</span>

      <span class="dc-size">
        <template v-if="rows[lib.id]?.loading">读取中…</template>
        <template v-else-if="rows[lib.id]?.error">—</template>
        <template v-else>
          <b>{{ (rows[lib.id]?.count ?? 0).toLocaleString('zh-CN') }}</b> 张 ·
          {{ formatBytes(rows[lib.id]?.bytes ?? 0) }}
        </template>
      </span>

      <span class="dc-retain">
        <select
          class="dc-select"
          :value="rows[lib.id]?.retainDays ?? lib.detailCacheDays ?? 90"
          :disabled="busyId !== null || rows[lib.id]?.loading"
          :aria-label="`${lib.name} 的保留期`"
          @change="saveRetainDays(lib, Number(($event.target as HTMLSelectElement).value))"
        >
          <option v-for="o in RETAIN_OPTIONS" :key="o.days" :value="o.days">{{ o.label }}</option>
        </select>
      </span>

      <span class="dc-actions">
        <button
          class="dc-clean"
          type="button"
          :disabled="busyId !== null || rows[lib.id]?.loading"
          @click="clean(lib)"
        >
          {{
            busyId === lib.id
              ? '处理中…'
              : (rows[lib.id]?.retainDays ?? lib.detailCacheDays ?? 90) > 0
                ? '立即清理'
                : '全部清理'
          }}
        </button>
      </span>

      <p v-if="rows[lib.id]?.error" class="dc-row-msg error">统计失败：{{ rows[lib.id].error }}</p>
      <p v-else-if="msg[lib.id]" class="dc-row-msg">{{ msg[lib.id] }}</p>
    </div>
  </div>

  <p class="dc-foot">
    超过保留期没打开过的会被清掉；今天打开过的即使点清理也会保留。删掉后下次打开会自动重新生成（HEIC 约 1
    秒）。 同步、导入或迁移进行中时无法清理，列表会提示稍后再试。
    <span class="dc-foot-note">保留期按库保存，改完立即生效。</span>
  </p>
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

/* 合计条：先给「一共占多少」，再往下看每个库（统一走公共语义令牌，见 DESIGN.md） */
.dc-summary {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 9px;
  padding: 10px 12px;
  border: 1px solid var(--border-card);
  border-radius: 10px;
  background: var(--surface-soft);
  font-size: 11.5px;
}
.dc-sum-k {
  color: var(--text-3);
}
.dc-sum-v {
  color: var(--text-1);
  font-weight: 650;
}
.dc-sum-note {
  color: var(--text-3);
  font-size: 10.5px;
}
.dc-refresh {
  display: inline-flex;
  align-items: center;
  height: 26px;
  margin-left: auto;
  padding: 0 11px;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: var(--bg-panel);
  color: var(--text-1);
  font: inherit;
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
  box-shadow: 0 1px 2px rgb(15 23 42 / 4%);
  cursor: pointer;
  transition:
    border-color 0.16s ease,
    color 0.16s ease,
    box-shadow 0.16s ease;
}
.dc-refresh:hover:not(:disabled) {
  border-color: var(--accent-strong);
  color: var(--accent-strong);
  box-shadow: 0 2px 6px rgb(10 132 255 / 12%);
}
.dc-refresh:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.dc-empty {
  margin: 18px 0 0;
  color: var(--text-3);
  font-size: 12px;
}

/* 一行一个库：库名 / 占用 / 保留期 / 操作。窄屏时保留期与操作换到第二行 */
.dc-table {
  margin-top: 12px;
  border: 1px solid var(--border-card);
  border-radius: 10px;
  overflow: hidden;
}
.dc-head,
.dc-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 136px 132px 88px;
  align-items: center;
  gap: 8px;
  padding: 0 12px;
}
.dc-head {
  height: 30px;
  background: var(--surface-soft);
  border-bottom: 1px solid var(--border-card);
  color: var(--text-3);
  font-size: 10.5px;
  font-weight: 600;
}
.dc-row {
  min-height: 42px;
  padding-top: 7px;
  padding-bottom: 7px;
  border-bottom: 1px solid var(--border-soft);
  font-size: 11.5px;
}
.dc-row:last-child {
  border-bottom: 0;
}
.dc-name {
  overflow: hidden;
  color: var(--text-1);
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dc-size {
  color: var(--text-2);
  white-space: nowrap;
}
.dc-size b {
  color: var(--text-1);
  font-weight: 650;
}
.dc-select {
  width: 100%;
  height: 26px;
  padding: 0 6px;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: var(--bg-panel);
  color: var(--text-1);
  font: inherit;
  font-size: 11px;
  cursor: pointer;
}
.dc-select:focus {
  outline: none;
  border-color: var(--accent-strong);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent-strong) 15%, transparent);
}
.dc-select:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}
.dc-actions {
  display: flex;
  justify-content: flex-end;
}
.dc-clean {
  display: inline-flex;
  align-items: center;
  height: 26px;
  padding: 0 10px;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: var(--bg-panel);
  color: var(--text-1);
  font: inherit;
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
  box-shadow: 0 1px 2px rgb(15 23 42 / 4%);
  cursor: pointer;
  transition:
    border-color 0.16s ease,
    color 0.16s ease,
    box-shadow 0.16s ease;
}
.dc-clean:hover:not(:disabled) {
  border-color: var(--accent-strong);
  color: var(--accent-strong);
  box-shadow: 0 2px 6px rgb(10 132 255 / 12%);
}
.dc-clean:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}
/* 反馈行横跨整行，紧跟在它所属的库下面 */
.dc-row-msg {
  grid-column: 1 / -1;
  margin: 0 0 2px;
  color: var(--text-3);
  font-size: 10.5px;
  line-height: 1.5;
}
.dc-row-msg.error {
  color: var(--warn);
}

.dc-foot {
  margin: 12px 0 0;
  color: var(--text-3);
  font-size: 10.5px;
  line-height: 1.65;
}
.dc-foot-note {
  margin-left: 4px;
  color: var(--text-3);
}

@media (max-width: 720px) {
  .dc-head {
    display: none;
  }
  .dc-row {
    grid-template-columns: minmax(0, 1fr) auto;
    row-gap: 6px;
  }
  .dc-name {
    grid-column: 1 / -1;
  }
  .dc-size {
    grid-column: 1 / 2;
  }
  .dc-retain {
    grid-column: 1 / 2;
  }
  .dc-actions {
    grid-column: 2 / 3;
    grid-row: 2 / 4;
    align-self: center;
  }
}
</style>
