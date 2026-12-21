<script setup lang="ts">
/**
 * 云端空间释放（设置中心 › 左侧导航）
 *
 * 这一页只是「入口 + 现状」，真正的操作在 VideoMigrateDialog 里。
 * 之所以拆成两层：迁移要跑一分钟以上，用户会关掉窗口去干别的；
 * 关掉之后这里要能接着说「迁移进行中 3/6」「已迁移 53 GB / 107 GB」。
 *
 * 库作用域：整页只对「当前激活库」有意义。切库时由父组件递增 libraryEpoch，
 * 这里 watch 到变化就重新拉一遍 —— 不做本地快照，避免出现「以为在操作 B 库」。
 *
 * 详情大图缓存的治理**不在本页**：那是本机派生文件、跟云端空间无关，
 * 归到设置中心「应用 › 详情大图缓存」独立页（2026-12-09 从本页迁出，2026-12-18 从库卡片再迁到导航页）。
 */
import { computed, onMounted, ref, watch } from 'vue'
import { fetchMigrateState, moveMigrateFixups } from '../api/client'
import { formatBytes } from '../utils/format'
import VideoMigrateDialog from './VideoMigrateDialog.vue'
import ErrorBox from './base/ErrorBox.vue'
import { usePolling } from '../composables/usePolling'
import { selectedLibraryId } from '../stores/librarySelection'
import type { LibraryInfo, MigrateStatusResult } from '../types'

const props = defineProps<{
  /** 视图重建纪元：切库后 +1，用来丢弃本页的库相关状态 */
  libraryEpoch: number
  /** 库名（父组件从 stats 取，避免这里再拉一份） */
  libraryName: string
  /** 库列表（设置中心外壳已持有并随 dataVersion 刷新，本页不再每 2 秒自己拉一份 /api/libraries） */
  libraries: LibraryInfo[]
}>()

const emit = defineEmits<{ changed: [] }>()

const lib = computed(() => props.libraries.find((l) => l.id === selectedLibraryId.value) ?? null)
const status = ref<MigrateStatusResult | null>(null)
const loading = ref(true)
const error = ref('')
const dialogOpen = ref(false)

const icloudVideos = computed(() => lib.value?.icloud?.videos ?? 0)
const icloudBytes = computed(() => status.value?.progress.totalBytes ?? 0)
const importedVideos = computed(() => lib.value?.imported?.videos ?? 0)
const progress = computed(() => status.value?.progress ?? null)
const running = computed(() => status.value?.state.status === 'running')
/** 已迁移进度（分母 = 当前 iCloud 视频总量；用台账的分子，切库也不会算错） */
const movedPct = computed(() => {
  const p = progress.value
  if (!p || p.totalBytes <= 0) return 0
  // 分母是「现在还在 iCloud 的 + 已经迁走的」，否则越迁越接近 100% 会失真
  const denom = p.totalBytes + p.movedBytes
  return denom <= 0 ? 0 : Math.min(100, (p.movedBytes / denom) * 100)
})
const hasStuck = computed(() => (status.value?.ledger.stuckCount ?? 0) > 0)
/** 待补搬明细（服务端只给前 20 条，按容量降序） */
const fixups = computed(() => status.value?.fixups ?? { total: 0, totalBytes: 0, items: [] })

/** 补搬：只搬本地，完全不碰云端（不需要预检，也不会启动 iCloud 会话） */
const fixing = ref(false)
const fixupMsg = ref('')

async function runFixups(): Promise<void> {
  if (fixing.value || running.value) return
  fixing.value = true
  fixupMsg.value = ''
  try {
    await moveMigrateFixups()
    // 补搬是后台任务：先给一句现状，进度继续靠 2 秒一次的轮询显示
    fixupMsg.value = '补搬已开始，进度见上方'
    await loadStatus()
    emit('changed')
  } catch (err) {
    fixupMsg.value = err instanceof Error ? err.message : String(err)
  } finally {
    fixing.value = false
  }
}

/* ============ 详情大图缓存（已迁到「应用 › 详情大图缓存」独立页，本页不持有） ============ */

async function loadStatus(): Promise<void> {
  try {
    status.value = await fetchMigrateState()
    error.value = ''
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err)
  } finally {
    loading.value = false
  }
}

/**
 * 自适应轮询：只拉迁移状态（库列表来自外壳 props，不再请求 /api/libraries）。
 * 迁移进行中 2 秒一次看进度；空闲 5 秒一次即可——服务状态与磁盘占用变化以十秒计。
 */
const polling = usePolling(loadStatus, {
  interval: () => (running.value ? 2000 : 5000),
  immediate: false,
})

onMounted(async () => {
  await loadStatus()
  polling.start()
})

// 切库：丢弃本页状态重拉（不做任何本地快照）
watch(
  () => props.libraryEpoch,
  async () => {
    status.value = null
    dialogOpen.value = false
    fixupMsg.value = ''
    await loadStatus()
  },
)

async function onDialogChanged(): Promise<void> {
  await loadStatus()
  emit('changed')
}
</script>

<template>
  <div class="sv-page">
    <div class="sv-title">
      云端空间释放<i class="sv-chip">· 当前库「{{ libraryName }}」</i>
    </div>
    <div class="sv-sub">把占空间的视频迁到本机，再从 iCloud 删除原片。</div>

    <ErrorBox :text="error" />

    <div class="sv-stats">
      <div class="sv-stat">
        <span class="k">云端备份目录 · 视频</span>
        <span class="v"
          >{{ icloudVideos.toLocaleString('zh-CN') }} 个<em v-if="icloudBytes > 0">
            · {{ formatBytes(icloudBytes) }}</em
          ></span
        >
      </div>
      <div class="sv-stat">
        <span class="k">本地导入目录 · 视频</span>
        <span class="v">{{ importedVideos.toLocaleString('zh-CN') }} 个</span>
      </div>
    </div>

    <div class="sv-entry">
      <p>按容量从大到小挑，迁到本地导入目录后删除云端。</p>
      <button
        class="sv-btn primary"
        type="button"
        :disabled="running || !status?.canMigrate"
        @click="dialogOpen = true"
      >
        {{ running ? '迁移进行中…' : '打开空间释放窗口' }}
      </button>
      <p class="sv-note">提示：删除只进「最近删除」，空间要等你在 iCloud 端清空后才释放。</p>
      <p v-if="!status?.canMigrate" class="sv-note warn">
        该库的 iCloud 链接不可用，请先在「照片库管理」里登录后再迁移。
      </p>
    </div>

    <div v-if="running" class="sv-running">
      <span class="dot"></span>
      迁移进行中 {{ status?.state.done }} / {{ status?.state.total }}
      <span class="what">{{ status?.state.message }}</span>
    </div>

    <div class="sv-done">
      <div class="sv-done-row">
        <span>已迁移</span>
        <span>
          {{ progress?.movedCount ?? 0 }} 个
          <template v-if="(progress?.movedBytes ?? 0) > 0">
            · {{ formatBytes(progress?.movedBytes ?? 0) }}</template
          >
        </span>
      </div>
      <div class="sv-bar"><i :style="{ width: `${movedPct.toFixed(1)}%` }"></i></div>
    </div>

    <div v-if="hasStuck" class="sv-stuck">
      <div class="sv-stuck-head">
        <span>
          有 {{ status?.ledger.stuckCount }} 个视频云端已删除但本地还没搬成<template
            v-if="fixups.totalBytes > 0"
            >，合计 {{ formatBytes(fixups.totalBytes) }}</template
          >。补搬只动本机文件，不会再碰云端。
        </span>
        <button class="sv-btn small" type="button" :disabled="fixing || running" @click="runFixups">
          {{ fixing ? '正在启动…' : `补搬 ${fixups.total || status?.ledger.stuckCount} 项` }}
        </button>
      </div>
      <ul v-if="fixups.items.length" class="sv-stuck-list">
        <li v-for="f in fixups.items" :key="f.id">
          <span class="n">{{ f.filename }}</span>
          <span class="s">{{ formatBytes(f.size) }}</span>
          <span v-if="f.error" class="e">{{ f.error }}</span>
        </li>
      </ul>
      <p v-if="fixups.total > fixups.items.length" class="sv-stuck-more">
        还有 {{ fixups.total - fixups.items.length }} 条未列出（按容量从大到小显示前
        {{ fixups.items.length }} 条）
      </p>
      <p v-if="fixupMsg" class="sv-stuck-msg">{{ fixupMsg }}</p>
    </div>

    <ul class="sv-rules">
      <li>只处理 iCloud 视频；实况照片的 MOV 不单独成行，天然排除</li>
      <li>单批最多 100 项；每批都要重新启动一次 iCloud 会话，一次多勾更划算</li>
      <li>本地导入目录已有同名文件就停下，不改名、不覆盖</li>
    </ul>

    <VideoMigrateDialog
      v-if="dialogOpen"
      :library-name="props.libraryName"
      @close="dialogOpen = false"
      @changed="onDialogChanged"
    />
  </div>
</template>

<style scoped>
/* ===== 云端空间释放：头部 + 摘要卡 + 状态卡 + 按钮，全部走公共语义令牌（见 DESIGN.md） ===== */
.sv-title {
  font-size: 15px;
  font-weight: 700;
  color: var(--text-1);
}
.sv-chip {
  margin-left: 9px;
  font-size: 11px;
  font-weight: 400;
  color: var(--text-3);
  letter-spacing: 0.2px;
}
.sv-sub {
  margin: 4px 0 14px;
  font-size: 11.5px;
  line-height: 1.55;
  color: var(--text-2);
}

/* 两行当前事实：浅底摘要卡，口径与详情大图缓存的合计条一致 */
.sv-stats {
  border: 1px solid var(--border-card);
  border-radius: 10px;
  background: var(--surface-soft);
  overflow: hidden;
}
.sv-stat {
  display: flex;
  align-items: baseline;
  gap: 10px;
  padding: 9px 12px;
}
.sv-stat + .sv-stat {
  border-top: 1px solid var(--border-soft);
}
.sv-stat .k {
  flex: 0 0 108px;
  font-size: 11.5px;
  color: var(--text-2);
}
.sv-stat .v {
  color: var(--text-1);
  font-size: 12px;
  font-weight: 650;
  font-variant-numeric: tabular-nums;
}
.sv-stat .v em {
  font-style: normal;
  font-weight: 400;
  color: var(--text-3);
}

.sv-entry {
  margin-top: 16px;
}
.sv-entry p {
  margin: 0;
  font-size: 11.5px;
  line-height: 1.55;
  color: var(--text-2);
}
.sv-entry .sv-btn {
  margin-top: 10px;
}
.sv-entry .sv-note {
  margin-top: 10px;
  font-size: 10.5px;
  line-height: 1.65;
  color: var(--text-3);
}
.sv-entry .sv-note.warn {
  color: var(--warn);
}

/* 动作按钮：普通态白底描边，整页唯一主操作淡蓝强调 */
.sv-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 26px;
  padding: 0 12px;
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
    box-shadow 0.16s ease,
    background 0.16s ease;
}
.sv-btn:hover:not(:disabled) {
  border-color: var(--accent-strong);
  color: var(--accent-strong);
  box-shadow: 0 2px 6px color-mix(in srgb, var(--accent-strong) 12%, transparent);
}
.sv-btn:focus-visible {
  outline: 2px solid var(--accent-strong);
  outline-offset: 2px;
}
.sv-btn:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}
.sv-btn.primary {
  border-color: color-mix(in srgb, var(--accent-strong) 40%, transparent);
  background: color-mix(in srgb, var(--accent-strong) 8%, transparent);
  color: var(--accent-ink);
}
.sv-btn.primary:hover:not(:disabled) {
  border-color: var(--accent-strong);
  background: color-mix(in srgb, var(--accent-strong) 15%, transparent);
  color: var(--accent-ink);
  box-shadow: 0 2px 6px color-mix(in srgb, var(--accent-strong) 12%, transparent);
}
.sv-btn.primary:disabled {
  border-color: var(--border);
  background: var(--bg-field);
  color: var(--text-3);
  box-shadow: none;
}
/* 内联小按钮（补搬）：高度与圆角不变，只收窄左右内边距 */
.sv-btn.small {
  padding: 0 10px;
}

/* 迁移进行中：浅蓝提示条，圆点用脉冲表示正在进行 */
.sv-running {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px 8px;
  margin-top: 14px;
  padding: 8px 11px;
  border: 1px solid color-mix(in srgb, var(--accent-strong) 20%, var(--border-card));
  border-radius: 8px;
  background: color-mix(in srgb, var(--accent-strong) 5%, var(--bg-panel));
  color: var(--text-1);
  font-size: 11px;
  line-height: 1.55;
  font-variant-numeric: tabular-nums;
}
.sv-running .dot {
  flex: 0 0 auto;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--accent);
  animation: sv-pulse 1.4s ease-in-out infinite;
}
.sv-running .what {
  color: var(--text-3);
}
@keyframes sv-pulse {
  0%,
  100% {
    opacity: 0.35;
  }
  50% {
    opacity: 1;
  }
}
@media (prefers-reduced-motion: reduce) {
  .sv-running .dot {
    animation: none;
  }
}

/* 已迁移进度：浅卡片 + 线性进度条 */
.sv-done {
  margin-top: 14px;
  padding: 10px 12px;
  border: 1px solid var(--border-card);
  border-radius: 10px;
  background: var(--surface-card);
}
.sv-done-row {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  gap: 8px;
  margin-bottom: 7px;
  color: var(--text-2);
  font-size: 11px;
}
.sv-done-row span:last-child {
  color: var(--text-1);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.sv-bar {
  height: 6px;
  border-radius: 999px;
  background: var(--chart-idle);
  overflow: hidden;
}
.sv-bar > i {
  display: block;
  height: 100%;
  border-radius: 999px;
  background: var(--accent);
  transition: width 0.4s ease;
}
@media (prefers-reduced-motion: reduce) {
  .sv-bar > i {
    transition: none;
  }
}

/* 待补搬 / 失败：统一用 --danger 派生浅底与描边，列表内容保持中性文字色 */
.sv-stuck {
  margin-top: 12px;
  padding: 10px 12px;
  border: 1px solid color-mix(in srgb, var(--danger) 22%, transparent);
  border-radius: 8px;
  background: color-mix(in srgb, var(--danger) 8%, transparent);
  color: var(--text-1);
  font-size: 11px;
  line-height: 1.6;
}
.sv-stuck-head {
  display: flex;
  align-items: flex-start;
  flex-wrap: wrap;
  gap: 8px 10px;
}
.sv-stuck-head > span {
  flex: 1 1 240px;
  color: var(--danger);
}
.sv-stuck-head .sv-btn {
  flex: 0 0 auto;
}
.sv-stuck-list {
  margin: 8px 0 0;
  padding: 0;
  list-style: none;
  max-height: 132px;
  overflow: auto;
}
.sv-stuck-list li {
  display: flex;
  align-items: baseline;
  gap: 8px;
  padding: 2px 0;
  color: var(--text-1);
  font-size: 10.5px;
}
.sv-stuck-list .n {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sv-stuck-list .s {
  flex: 0 0 auto;
  color: var(--text-3);
  font-variant-numeric: tabular-nums;
}
.sv-stuck-list .e {
  flex: 0 1 auto;
  color: var(--text-3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sv-stuck-more {
  margin: 6px 0 0;
  color: var(--text-3);
  font-size: 10.5px;
}
.sv-stuck-msg {
  margin: 8px 0 0;
  color: var(--danger);
  font-size: 10.5px;
}

/* 规则说明：浅卡片承载，不用 --text-3 写长句 */
.sv-rules {
  margin: 14px 0 0;
  padding: 9px 12px;
  list-style: none;
  border: 1px solid var(--border-card);
  border-radius: 10px;
  background: var(--surface-card);
}
.sv-rules li {
  position: relative;
  padding: 3px 0 3px 12px;
  font-size: 10.5px;
  line-height: 1.65;
  color: var(--text-2);
}
.sv-rules li::before {
  content: '';
  position: absolute;
  left: 1px;
  top: 10px;
  width: 4px;
  height: 4px;
  border-radius: 50%;
  background: var(--text-3);
  opacity: 0.65;
}

@media (max-width: 640px) {
  .sv-stat {
    flex-wrap: wrap;
    gap: 2px 10px;
  }
  .sv-stat .k {
    flex-basis: 100%;
  }
  .sv-stuck-head > span {
    flex-basis: 100%;
  }
}
</style>
