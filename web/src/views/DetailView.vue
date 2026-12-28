<script setup lang="ts">
/**
 * DetailView —— 详情页（对标 iCloud OneUp）
 *
 * 行为对齐实测结论：
 *   - 大图用 detail 档（1600px WebP），渐进加载（先占位后淡入）
 *   - 方向键/点击切换，切换时预取邻居大图（隐藏 Image 预热），回来秒开
 *   - type=live → 实况照片（按住播放）；type=video → 原生视频播放器
 *   - hash 路由深链：#/photo/:id
 *   - 顶栏：左（返回+文件名）· 中（拍摄时间 + "第 N / total 项"）· 右（信息按钮）
 *   - 「信息」：右侧抽屉 InfoPanel，实时拉取 /api/assets/:id/info
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { fetchAsset, fetchAssetInfo, thumbUrl } from '../api/client'
import type { AssetDetail, AssetInfo } from '../types'
import { formatTakenShort } from '../utils/format'
import LivePhoto from '../components/detail/LivePhoto.vue'
import VideoStage from '../components/detail/VideoStage.vue'
import InfoPanel from '../components/detail/InfoPanel.vue'
import { useAssetStore } from '../stores/assets'
import { useSearchStore } from '../stores/search'
import { useFilterStore } from '../stores/filter'
import { deleteAssets, RequestTimeoutError } from '../api/client'
import { cloudDeleteRescanResultDetail, scheduleCloudDeleteHint } from '../utils/cloudDeleteNotice'
import { toast } from '../stores/toast'
import DeleteConfirm from '../components/DeleteConfirm.vue'

const route = useRoute()
const router = useRouter()

const detail = ref<AssetDetail | null>(null)
const loading = ref(false)
const loadError = ref(false)
/** 大图 <img> 加载失败（坏图/生成失败时显示占位，避免破损图标） */
const photoError = ref(false)

/** 请求序号守卫：快速连按 ←→ 时丢弃过期响应（修复审查 P1-④ 竞态） */
let loadSeq = 0

/** 信息面板状态：是否打开 / 拉取中 / 数据 */
const assetStore = useAssetStore()
const filterStore = useFilterStore()
const searchStore = useSearchStore()
/** 详情页删除：确认弹框 + 删除请求进行中 */
const confirmDeleteOpen = ref(false)
const deleting = ref(false)
const infoOpen = ref(false)
const infoLoading = ref(false)
const info = ref<AssetInfo | null>(null)
/** 信息请求序号守卫（切换资产时丢弃过期响应） */
let infoSeq = 0

/** 当前 id（来自路由参数） */
const currentId = computed(() => Number(route.params.id))

/** 大图 URL（detail 档；rev 联动内容版本，覆盖后自动换新图） */
const bigSrc = computed(() => (detail.value ? thumbUrl(detail.value.id, 'detail', detail.value.rev) : ''))

/** 占位图 URL（grid 档，照片墙已生成 + 浏览器已缓存 → 秒出；detail 加载完前模糊铺底） */
const placeholderSrc = computed(() =>
  detail.value ? thumbUrl(detail.value.id, 'grid', detail.value.rev) : '',
)

/** 根据类型选择展示器 */
const isLive = computed(() => detail.value?.type === 'live')
const isVideo = computed(() => detail.value?.type === 'video')

/** 顶栏：拍摄时间短格式（"2026年8月31日 15:45"，对齐 iCloud 顶栏） */
const timeText = computed(() => (detail.value ? formatTakenShort(detail.value.dateTaken) : ''))

/**
 * 加载指定 id 的详情。
 * 竞态说明：切换 id 后若旧请求晚返回，会覆盖当前显示（文件名/序号错位）。
 * 每次 load 递增 loadSeq，只有 seq 与最新一致的响应才允许写入 state。
 */
async function load(id: number): Promise<void> {
  const seq = ++loadSeq
  loading.value = true
  loadError.value = false
  photoError.value = false
  try {
    const data = await fetchAsset(id, {
      source: filterStore.apiSource,
      type: filterStore.apiType,
    })
    if (seq !== loadSeq) return // 过期响应：丢弃，不覆盖新数据
    detail.value = data
    // 预取下一个邻居的大图（隐藏 Image 预热，切换时直接命中浏览器缓存）。
    // 必须带 next 的 mtime：URL 与详情页实际加载一致，预取才能命中
    // （2026-10-07 体检修复：旧实现没传 rev，预取 URL 落到默认版本号，
    // 与详情 URL 不同 → 浏览器缓存键不同 → 预取永不命中，白白发请求）。
    if (data.nextId) {
      const img = new Image()
      img.src = thumbUrl(data.nextId, 'detail', data.nextRev ?? 0)
    }
  } catch {
    if (seq !== loadSeq) return
    loadError.value = true
  } finally {
    if (seq === loadSeq) loading.value = false
  }
}

/** 打开信息面板：懒拉取（点开才解析原文件 EXIF，低频操作） */
async function openInfo(): Promise<void> {
  if (infoOpen.value) return // 已打开则忽略（按钮 toggle 在关闭处处理）
  infoOpen.value = true
  infoLoading.value = true
  info.value = null
  const seq = ++infoSeq
  try {
    const data = await fetchAssetInfo(currentId.value)
    if (seq !== infoSeq) return // 已切换资产：丢弃过期响应
    info.value = data
  } catch {
    if (seq !== infoSeq) return
    info.value = null
  } finally {
    if (seq === infoSeq) infoLoading.value = false
  }
}

/** 打开删除确认；上一张还在删时给解释，而不是让按钮灰着不说话 */
function openDeleteConfirm(): void {
  if (deleting.value) {
    toast.info('上一张还在删除中，完成后才能继续删除。')
    return
  }
  confirmDeleteOpen.value = true
}

/**
 * 详情页删除：确认 → 立即跳相邻张 → 后端跑完用通知条汇报结果。
 *
 * 为什么不等结果再跳：走云端删除要 icloudpd 一趟（十几秒起），停在这一页转圈
 * 体验比批量删除还差——用户已经决定删了，没必要盯着它。跳走后顶部通知条会
 * 说明成功还是「没删成、文件仍在」，用户想重试可以再回来。
 */
async function onConfirmDelete(deleteCloud: boolean): Promise<void> {
  const id = currentId.value
  const d = detail.value
  if (!d) return
  const next = d.nextId
  const prev = d.prevId

  confirmDeleteOpen.value = false
  deleting.value = true
  // 与照片墙同一套：删除期间只打「删除中」标记，等后端确认后再对齐缓存（否则重拉会把这张塞回来）
  assetStore.hideAssets([id])
  searchStore.hideAssets([id])
  if (next != null) void router.push({ name: 'detail', params: { id: String(next) } })
  else if (prev != null) void router.push({ name: 'detail', params: { id: String(prev) } })
  else void router.push({ name: 'grid' })

  const progress = toast.loading(
    deleteCloud ? '正在删除这张照片（含 iCloud 云端原片）…' : '正在删除这张照片…',
  )
  const stopRescanHint = deleteCloud ? scheduleCloudDeleteHint(progress) : () => {}

  try {
    const result = await deleteAssets([id], deleteCloud)
    const rescanNote = cloudDeleteRescanResultDetail(result.outcomes)
    // R-15：文件删不掉时后端保留 DB 行 → 本地也不移除，提示可重试
    const failedIds = new Set((result.failed ?? []).map((f) => f.id))
    if (failedIds.has(id)) {
      toast.update(progress, {
        kind: 'error',
        message: '这张照片未能删除：源文件被占用或权限不足。',
        detail: '文件仍在原处，可以稍后重试。',
      })
      return
    }
    // 云端没删成功时后端刻意保留了本地文件（否则下次同步又拉回来）。
    // skipped-local-missing 是另一类：本机这份对不上，后端**没发请求给云端**。
    const cloudBad = (result.outcomes ?? []).find(
      (o) => o.cloud === 'failed' || o.cloud === 'ambiguous' || o.cloud === 'skipped-local-missing',
    )
    if (cloudBad) {
      const untrusted = cloudBad.cloud === 'skipped-local-missing'
      toast.update(progress, {
        kind: 'error',
        message: untrusted
          ? '本机这份照片不在或已变化，云端原片没有删除。'
          : '云端原片未能删除，本地文件已保留。',
        detail: [
          untrusted
            ? `${cloudBad.note ?? '本机副本不可信'}。先确认照片盘已挂载、再重新扫描，之后可以重试。`
            : (cloudBad.note ?? '原因未知'),
          rescanNote,
        ]
          .filter(Boolean)
          .join('\n'),
      })
      return
    }
    assetStore.removeAssets([id])
    searchStore.removeAssets([id])
    assetStore.clearHidden()
    searchStore.clearHidden()
    toast.update(progress, {
      kind: 'success',
      message: deleteCloud ? '已删除，iCloud 云端原片也已删除。' : '已删除。',
      detail: rescanNote ?? undefined,
    })
  } catch (err) {
    toast.update(progress, {
      kind: 'error',
      message: err instanceof Error ? err.message : '删除失败，请检查后端服务',
      detail:
        err instanceof RequestTimeoutError
          ? deleteCloud
            ? '后台可能仍在删除云端原片，请稍后刷新确认，不要立即重复删除。'
            : '后台可能仍在处理，请稍后刷新确认后再重试。'
          : '照片和云端原片都还在原处。',
    })
  } finally {
    stopRescanHint()
    deleting.value = false
    // 兜底：失败或异常分支都不能让这张永久隐身
    assetStore.clearHidden()
    searchStore.clearHidden()
  }
}
function closeInfo(): void {
  infoSeq++
  infoOpen.value = false
  info.value = null
  infoLoading.value = false
}

/** 切到邻居 */
function go(direction: 1 | -1): void {
  const target = direction === 1 ? detail.value?.nextId : detail.value?.prevId
  if (target == null) return
  void router.push({ name: 'detail', params: { id: String(target) } })
}

/** 键盘导航 */
function onKeydown(e: KeyboardEvent): void {
  // 信息面板打开时这里**不会**收到 Esc：InfoPanel 的 ModalShell 已在 window 捕获阶段
  // 响应并 stopImmediatePropagation（见 composables/useEscapeStack.ts）。
  // 原来这里守着 `if (infoOpen && Escape) closeInfo()`，现在那条分支是死代码，删掉
  if (e.key === 'ArrowRight' || e.key === ' ') {
    e.preventDefault()
    go(1)
  } else if (e.key === 'ArrowLeft') {
    e.preventDefault()
    go(-1)
  } else if (e.key === 'Escape') {
    void router.push({ name: 'grid' })
  }
}

onMounted(() => {
  window.addEventListener('keydown', onKeydown)
  void load(currentId.value)
})

watch(currentId, (id) => {
  void load(id)
  // 切换资产时关闭信息面板（面板数据属于上一个资产）
  if (infoOpen.value) closeInfo()
})

onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown))
</script>

<template>
  <div class="detail-view">
    <!-- 顶栏：左（返回+文件名）｜中（时间+序号/总数，绝对居中）｜右（信息按钮） -->
    <div class="detail-topbar">
      <div class="tb-left">
        <button class="back" @click="router.push({ name: 'grid' })">← 返回</button>
        <span class="name" :title="detail?.filename">{{ detail?.filename ?? '…' }}</span>
      </div>

      <div class="tb-center">
        <div class="time">{{ timeText }}</div>
        <div v-if="detail" class="count">
          {{ detail.position.toLocaleString() }} / {{ detail.total.toLocaleString() }} 项
        </div>
      </div>

      <div class="tb-right">
        <button class="del-btn" title="删除此项目" @click="openDeleteConfirm">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path
              d="M3 6h18M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2m3 0v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"
              stroke="currentColor"
              stroke-width="1.8"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
            <path d="M10 11v6M14 11v6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" />
          </svg>
        </button>
        <button
          class="info-btn"
          aria-label="信息"
          :class="{ active: infoOpen }"
          @click="infoOpen ? closeInfo() : openInfo()"
        >
          i
        </button>
      </div>
    </div>

    <!-- 舞台 -->
    <div class="stage" :class="{ dim: loading }" @click.self="router.push({ name: 'grid' })">
      <div v-if="loadError" class="center-hint">加载失败</div>
      <div v-else-if="detail">
        <!-- 实况照片：按住播放 -->
        <LivePhoto v-if="isLive" :id="detail.id" :rev="detail.rev" />
        <!-- 普通视频：原生播放器（传 rev：封面 poster 随源视频覆盖刷新） -->
        <VideoStage v-else-if="isVideo" :id="detail.id" :rev="detail.rev" />
        <!-- 普通照片：大图（detail 档淡入；失败时显示占位而非破损图标） -->
        <div v-else class="photo-stage">
          <img :src="placeholderSrc" class="photo-placeholder" alt="" draggable="false" />
          <img
            v-if="!photoError"
            :src="bigSrc"
            class="big-photo"
            alt=""
            draggable="false"
            @error="photoError = true"
          />
          <div v-else class="center-hint">图片加载失败</div>
        </div>
      </div>
    </div>

    <!-- 左右切换（隐藏式，hover 出现） -->
    <button v-if="detail?.prevId != null" class="nav prev" @click="go(-1)">‹</button>
    <button v-if="detail?.nextId != null" class="nav next" @click="go(1)">›</button>

    <!-- 删除确认弹框（详情页单张删除） -->
    <DeleteConfirm
      v-if="confirmDeleteOpen"
      :count="1"
      :cloud-count="detail?.source === 'icloud' ? 1 : 0"
      @confirm="onConfirmDelete"
      @cancel="confirmDeleteOpen = false"
    />
    <!-- 信息抽屉 -->
    <InfoPanel v-if="infoOpen" :info="info" :loading="infoLoading" @close="closeInfo" />
  </div>
</template>

<style scoped>
.detail-view {
  position: absolute;
  inset: 0;
  /* 详情查看区使用全局浅色变量（定义在 index.html） */
  background: var(--detail-bg);
  display: flex;
  flex-direction: column;
}
.detail-topbar {
  position: relative; /* 作为中栏绝对居中的定位参考 */
  display: flex;
  align-items: center;
  gap: 16px;
  height: 52px;
  padding: 0 16px;
  flex-shrink: 0;
}
.tb-left {
  flex: 1;
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
}
.tb-center {
  /* 真正居中（不随左右内容宽度偏移） */
  position: absolute;
  left: 50%;
  transform: translateX(-50%);
  text-align: center;
  pointer-events: none;
}
.tb-right {
  flex: 1;
  display: flex;
  justify-content: flex-end;
}
.time {
  font-size: 13px;
  font-weight: 600;
  color: var(--detail-text-1);
  white-space: nowrap;
}
.count {
  font-size: 11px;
  color: var(--detail-text-2);
  margin-top: 2px;
  white-space: nowrap;
}
.back {
  background: none;
  border: 1px solid var(--detail-border);
  color: var(--detail-text-1);
  font-size: 12px;
  padding: 5px 12px;
  border-radius: 6px;
  cursor: pointer;
  flex-shrink: 0;
  transition: background 0.15s ease;
}
.back:hover {
  background: var(--bg-hover);
}
.back:focus-visible,
.info-btn:focus-visible,
.del-btn:focus-visible,
.nav:focus-visible {
  outline: 2px solid var(--accent-strong);
  outline-offset: 2px;
}
.name {
  font-size: 13px;
  color: var(--detail-text-1);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.info-btn {
  width: 34px;
  height: 34px;
  border-radius: 50%;
  border: 1px solid var(--detail-border);
  background: none;
  color: var(--accent-strong);
  font-size: 17px;
  font-style: italic;
  font-family: Georgia, serif;
  line-height: 1;
  cursor: pointer;
  transition:
    background 0.15s,
    color 0.15s;
}
.info-btn:hover {
  background: var(--bg-hover);
  color: var(--accent-strong);
}
.info-btn.active {
  background: var(--accent-strong);
  color: var(--bg-panel);
  border-color: var(--accent-strong);
}
.stage {
  flex: 1;
  min-height: 0;
  position: relative;
  transition: opacity 0.2s ease;
}
.stage.dim {
  opacity: 0.6;
}
.photo-stage {
  /* 同 LivePhoto/VideoStage：flex item 内 height:100% 不解析，absolute 撑满 */
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
}
/* 占位（grid 档）：铺满舞台 + 模糊 + 轻微放大（防模糊边缘透出背景黑边） */
.photo-placeholder {
  position: absolute;
  inset: 0;
  margin: auto;
  max-width: 100%;
  max-height: 100%;
  object-fit: contain;
  filter: blur(16px);
  transform: scale(1.02);
  opacity: 0.9;
}
.big-photo {
  position: absolute;
  inset: 0;
  margin: auto;
  max-width: 100%;
  max-height: 100%;
  object-fit: contain;
  opacity: 0;
  animation: fadeIn 0.3s ease forwards; /* 对标 iCloud 0.3s 淡入 */
}
@keyframes fadeIn {
  to {
    opacity: 1;
  }
}
.center-hint {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--detail-text-2);
  font-size: 13px;
}
.nav {
  position: absolute;
  top: 50%;
  transform: translateY(-50%);
  width: 44px;
  height: 44px;
  border-radius: 50%;
  border: none;
  background: color-mix(in srgb, var(--text-1) 45%, transparent);
  color: var(--bg-panel);
  font-size: 22px;
  cursor: pointer;
  opacity: 0;
  transition: opacity 0.2s ease;
  z-index: 5;
}
.detail-view:hover .nav {
  opacity: 1;
}
.nav:hover {
  background: color-mix(in srgb, var(--text-1) 70%, transparent);
}
.nav.prev {
  left: 14px;
}
.nav.next {
  right: 14px;
}

/* 删除按钮（信息按钮旁）：同款圆形描边，垃圾桶图标蓝色（与信息按钮统一） */
.del-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 34px;
  height: 34px;
  border-radius: 50%;
  border: 1px solid var(--detail-border);
  background: none;
  color: var(--accent-strong);
  cursor: pointer;
  transition:
    background 0.15s,
    color 0.15s;
}
.del-btn:hover:not(:disabled) {
  background: var(--bg-hover);
}
.del-btn:disabled {
  opacity: 0.4;
  cursor: default;
}
@media (prefers-reduced-motion: reduce) {
  .stage,
  .nav,
  .back,
  .info-btn,
  .del-btn {
    transition: none;
  }
  .big-photo {
    opacity: 1;
    animation: none;
  }
}
</style>
