<script setup lang="ts">
/**
 * 存储优化（设置中心 › 左侧导航）
 *
 * 这一页只是「入口 + 现状」，真正的操作在 VideoMigrateDialog 里。
 * 之所以拆成两层：迁移要跑一分钟以上，用户会关掉窗口去干别的；
 * 关掉之后这里要能接着说「迁移进行中 3/6」「已迁移 53 GB / 107 GB」。
 *
 * 库作用域：整页只对「当前激活库」有意义。切库时由父组件递增 libraryEpoch，
 * 这里 watch 到变化就重新拉一遍 —— 不做本地快照，避免出现「以为在操作 B 库」。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { fetchLibraries, fetchMigrateState } from '../api/client'
import { formatBytes } from '../utils/format'
import VideoMigrateDialog from './VideoMigrateDialog.vue'
import type { LibraryInfo, MigrateStatusResult } from '../types'

const props = defineProps<{
  /** 视图重建纪元：切库后 +1，用来丢弃本页的库相关状态 */
  libraryEpoch: number
  /** 库名（父组件从 stats 取，避免这里再拉一份） */
  libraryName: string
}>()

const emit = defineEmits<{ changed: [] }>()

const lib = ref<LibraryInfo | null>(null)
const status = ref<MigrateStatusResult | null>(null)
const loading = ref(true)
const error = ref('')
const dialogOpen = ref(false)

let timer: number | null = null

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

async function loadStatus(): Promise<void> {
  try {
    const [s, libs] = await Promise.all([fetchMigrateState(), fetchLibraries()])
    status.value = s
    lib.value = libs.libraries.find((l) => l.active) ?? null
    error.value = ''
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err)
  } finally {
    loading.value = false
  }
}

function startPolling(): void {
  stopPolling()
  timer = window.setInterval(() => {
    void loadStatus()
  }, 2000)
}
function stopPolling(): void {
  if (timer != null) {
    window.clearInterval(timer)
    timer = null
  }
}

onMounted(async () => {
  await loadStatus()
  startPolling()
})
onBeforeUnmount(stopPolling)

// 切库：丢弃本页状态重拉（不做任何本地快照）
watch(
  () => props.libraryEpoch,
  async () => {
    status.value = null
    lib.value = null
    dialogOpen.value = false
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
      存储优化<i class="sv-chip">· 当前库「{{ libraryName }}」</i>
    </div>
    <div class="sv-sub">把占空间的视频迁到本机，再从 iCloud 删除原片。</div>

    <p v-if="error" class="sv-error">{{ error }}</p>

    <div class="sv-stat">
      <span class="k">iCloud 视频</span>
      <span class="v">{{ icloudVideos.toLocaleString('zh-CN') }} 个<em v-if="icloudBytes > 0"> · {{ formatBytes(icloudBytes) }}</em></span>
    </div>
    <div class="sv-stat">
      <span class="k">导入目录视频</span>
      <span class="v">{{ importedVideos.toLocaleString('zh-CN') }} 个</span>
    </div>

    <div class="sv-entry">
      <p>按容量从大到小挑，迁到导入目录后删除云端。</p>
      <button class="sv-btn primary" type="button" :disabled="running || !status?.canMigrate" @click="dialogOpen = true">
        {{ running ? '迁移进行中…' : '打开视频迁移' }}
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
          <template v-if="(progress?.movedBytes ?? 0) > 0"> · {{ formatBytes(progress?.movedBytes ?? 0) }}</template>
        </span>
      </div>
      <div class="sv-bar"><i :style="{ width: `${movedPct.toFixed(1)}%` }"></i></div>
    </div>

    <div v-if="hasStuck" class="sv-stuck">
      有 {{ status?.ledger.stuckCount }} 个视频云端已删除但本地还没搬成。重新打开迁移窗口可以补搬（不会再动云端）。
    </div>

    <ul class="sv-rules">
      <li>只处理 iCloud 视频；实况照片的 MOV 不单独成行，天然排除</li>
      <li>单批最多 100 项；每批都要重新启动一次 iCloud 会话，一次多勾更划算</li>
      <li>导入目录已有同名文件就停下，不改名、不覆盖</li>
    </ul>

    <VideoMigrateDialog v-if="dialogOpen" @close="dialogOpen = false" @changed="onDialogChanged" />
  </div>
</template>

<style scoped>
.sv-page { padding-bottom: 8px; }
.sv-title { font-size: 15px; font-weight: 700; color: var(--text-1); }
.sv-chip { margin-left: 9px; font-size: 11px; font-weight: 400; color: var(--text-3); letter-spacing: 0.2px; }
.sv-sub { margin: 4px 0 18px; font-size: 12px; color: var(--text-2); }
.sv-error { margin: 0 0 12px; font-size: 11.5px; color: #d9534f; }

.sv-stat {
  display: flex;
  align-items: baseline;
  gap: 10px;
  padding: 11px 0;
  border-bottom: 1px solid var(--border);
}
.sv-stat .k { flex: 0 0 108px; font-size: 12px; color: var(--text-2); }
.sv-stat .v { font-size: 12.5px; color: var(--text-1); }
.sv-stat .v em { font-style: normal; color: var(--text-3); }

.sv-entry { margin-top: 22px; }
.sv-entry p { margin: 0; font-size: 11.5px; line-height: 1.6; color: var(--text-2); }
.sv-entry .sv-btn { margin-top: 12px; }
.sv-note { margin-top: 14px !important; font-size: 11px !important; color: var(--text-3) !important; }
.sv-note.warn { color: #b07400 !important; }

.sv-btn {
  padding: 5px 11px;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: var(--bg-panel);
  color: var(--text-2);
  font-size: 11.5px;
  cursor: pointer;
}
.sv-btn:hover:not(:disabled) { border-color: var(--accent); color: var(--accent); }
.sv-btn:disabled { cursor: not-allowed; color: var(--text-3); opacity: 0.7; }
.sv-btn.primary { border-color: var(--accent); background: var(--accent); color: #fff; font-weight: 600; }
.sv-btn.primary:hover:not(:disabled) { filter: brightness(1.06); color: #fff; }
.sv-btn.primary:disabled { background: var(--bg-field); border-color: var(--border); color: var(--text-3); }
.sv-running {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 18px;
  font-size: 11.5px;
  color: var(--text-2);
}
.sv-running .dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--accent);
  animation: sv-pulse 1.4s ease-in-out infinite;
}
.sv-running .what { color: var(--text-3); }
@keyframes sv-pulse { 0%, 100% { opacity: 0.35; } 50% { opacity: 1; } }

.sv-done { margin-top: 26px; }
.sv-done-row { display: flex; justify-content: space-between; margin-bottom: 6px; font-size: 11px; color: var(--text-3); }
.sv-bar { height: 4px; border-radius: 2px; background: var(--bg-field); overflow: hidden; }
.sv-bar > i { display: block; height: 100%; border-radius: 2px; background: var(--accent); transition: width 0.4s ease; }

.sv-stuck {
  margin-top: 14px;
  padding: 9px 11px;
  border-radius: 8px;
  background: rgb(217 83 79 / 10%);
  color: #b03a37;
  font-size: 11px;
  line-height: 1.6;
}

.sv-rules { margin: 22px 0 0; padding: 0; list-style: none; }
.sv-rules li { position: relative; padding: 3px 0 3px 13px; font-size: 11px; line-height: 1.6; color: var(--text-3); }
.sv-rules li::before {
  content: '';
  position: absolute;
  left: 0;
  top: 10px;
  width: 4px;
  height: 4px;
  border-radius: 50%;
  background: var(--text-3);
  opacity: 0.6;
}
</style>
