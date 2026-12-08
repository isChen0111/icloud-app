<script setup lang="ts">
/**
 * GridItem —— 网格单项
 *
 * 渲染层级：
 *   1. 灰色底色容器（方形，固定宽高）→ 保证滚动时布局零抖动
 *   2. 缩略图 URL 按需请求（320px WebP）
 *   3. 图片加载完成后淡入，期间保持底色占位
 *
 * 类型徽标：
 *   ▶ 视频（右下角）
 *   LIVE 实况照片（右上角，对标 iCloud 的实况徽标）
 *
 * 来源徽标（左下角，2026-12-08）：
 *   只给导入目录下的资产打，因为「云端目录」是默认状态——在默认状态上全覆盖地
 *   打标，等于把整面墙变成徽标墙，反而看不出区别。没有徽标 = 云端与本机都有。
 */
import { computed, ref } from 'vue'
import { useRouter } from 'vue-router'
import { useLazyImage } from '../composables/useLazyImage'
import { formatDuration } from '../utils/format'
import type { AssetDto } from '../types'

const props = defineProps<{
  asset: AssetDto
  width: number
  selected: boolean
  /** 选中动作由全局 selection store 提供（照片墙/搜索同用一套，审查 C-17）：
   *  组件不硬编码任何数据源 store，避免搜索结果点选写进照片墙选中集导致误删。
   *  注意选中的「生命周期」由 GridView 的 datasetKey 统一管理——切换数据集即清空，
   *  所以这里不需要关心当前是照片墙还是搜索结果。 */
  selectOnly: (id: number) => void
  toggleSelect: (id: number) => void
  clearSelection: () => void
}>()
const router = useRouter()

// rev 传 getter 而非快照值（R-12）：组件 key 是 asset.id，源文件被覆盖后组件不会重建，
// 只有现读 props.asset.rev 才能拿到新版本号去换缩略图 URL
const { src, rootRef, onLoadFinished } = useLazyImage(props.asset.id, 'grid', () => props.asset.rev)
const imageLoaded = ref(false)

/** 占位底色：按 id 生成一个稳定的浅灰渐变（视觉上比纯灰更柔和） */
const placeholderBg = computed(() => {
  const hue = (props.asset.id * 37) % 360
  return `hsl(${hue}, 12%, 22%)`
})

/**
 * 来源徽标。三态里 `cloud` 不显示（那是默认状态，见文件头注释）。
 *
 * 文案刻意短到 3 个字：12 列时单格只有九十来像素，再长就会盖住画面主体。
 * 完整解释放 title（桌面悬停可见）与详情页「来源」行（点开就能读到）。
 */
const sourceBadge = computed<{ text: string; tip: string } | null>(() => {
  if (props.asset.provenance === 'migrated') {
    return { text: '已迁出', tip: '从云端迁移到本机，云端原片已删除' }
  }
  if (props.asset.provenance === 'local') {
    return { text: '仅本机', tip: '本机独有：其他设备导入或上传，从未上传到云端' }
  }
  return null
})


/** 单击 = 单选；Ctrl/⌘+单击 = 追加多选（stop 冒泡防触发空白清空） */
function onSelect(e: MouseEvent): void {
  e.stopPropagation()
  if (e.ctrlKey || e.metaKey) props.toggleSelect(props.asset.id)
  else props.selectOnly(props.asset.id)
}

/** 双击 = 进详情（先清空选中，避免返回后误删） */
function openDetail(): void {
  props.clearSelection()
  router.push({ name: 'detail', params: { id: String(props.asset.id) } })
}

</script>
<template>
  <div
    class="grid-item"
    :style="{
      width: `${width}px`,
      height: `${width}px`,
      background: placeholderBg,
    }"
    @click="onSelect"
    @dblclick="openDetail"
  >
    <!-- 底色占位/懒加载锚点：进入视口后请求缩略图，加载完成再淡入 -->
    <div ref="rootRef" class="thumb-layer">
      <img
        v-if="src"
        :src="src"
        class="thumb real"
        :class="{ loaded: imageLoaded }"
        alt=""
        decoding="async"
        @load="
          imageLoaded = true;
          onLoadFinished()
        "
        @error="onLoadFinished"
      />
    </div>

    <!-- 选中态叠加层：绝对定位在缩略图内部，不参与流布局（虚拟滚动行高零影响） -->
    <div v-if="selected" class="select-overlay" aria-hidden="true">
      <span class="check-badge">✓</span>
    </div>
    <!-- hover 提示可选中（虚线圆圈，iCloud 桌面端风格） -->
    <!-- 类型徽标：实况 LIVE（右上）/ 视频时长胶囊（右下，对齐 iCloud 缩略图视频时长条） -->
    <span v-if="asset.type === 'live'" class="badge live">LIVE</span>
    <span v-else-if="asset.type === 'video'" class="badge duration">
      <svg width="7" height="8" viewBox="0 0 7 8" fill="currentColor" aria-hidden="true"><path d="M0 0l7 4-7 4z" /></svg>
      {{ formatDuration(asset.duration) }}
    </span>
    <!-- 来源徽标（左下）：只有导入目录下的资产需要区分，云端目录不打。
         极密网格（12 列时单格约 60px）会和右下角时长胶囊挤到一起，此时不显示——
         那个密度下本来也读不清三个字，详情页里有完整说明。 -->
    <span v-if="sourceBadge && width >= 72" class="badge src" :title="sourceBadge.tip">{{ sourceBadge.text }}</span>
  </div>
</template>

<style scoped>
.grid-item {
  position: relative;
  flex-shrink: 0;
  border-radius: 6px;
  overflow: hidden;
  cursor: pointer;
  user-select: none;
  transition: transform 0.12s ease;
}
.grid-item:hover { transform: scale(1.02); z-index: 2; }
.thumb-layer {
  position: absolute;
  inset: 0;
}
.thumb {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
}
/* 图片加载完成后淡入；加载期间显示容器底色 */
.thumb.real { opacity: 0; transition: opacity 0.3s ease; }
.thumb.real.loaded { opacity: 1; }
.badge {
  position: absolute;
  display: flex;
  align-items: center;
  gap: 4px;
  font-size: 9px;
  font-weight: 600;
  letter-spacing: 0.8px;
  padding: 2px 7px;
  border-radius: 999px;
  background: rgba(0, 0, 0, 0.5);
  backdrop-filter: blur(4px);
  color: #fff;
  line-height: 1.4;
}
.badge.live { top: 6px; right: 6px; }
.badge.duration {
  bottom: 6px;
  right: 6px;
  font-size: 10px;
  font-weight: 500;
  letter-spacing: 0.3px;
  padding: 2px 6px;
}
.badge.duration svg { flex-shrink: 0; }
/* 来源徽标：比类型徽标更轻——它只说明「云端有没有」，不该跟时长/LIVE 抢注意力。
 * 字号与字距按中文调：默认的 0.8px 字距是给拉丁字母留的，中文会显松散。 */
.badge.src {
  bottom: 6px;
  left: 6px;
  font-size: 9px;
  font-weight: 500;
  letter-spacing: 0.2px;
  padding: 1px 5px;
  background: rgba(0, 0, 0, 0.38);
}

/* 选中态：蓝色边框 + 左上角对勾（画在缩略图内，不影响外部布局计算） */
.select-overlay {
  position: absolute;
  inset: 0;
  z-index: 3;
  border: 3px solid #0a84ff;
  border-radius: 6px;
  box-sizing: border-box;
  background: rgba(10, 132, 255, 0.1);
  pointer-events: none;
}
.check-badge {
  position: absolute;
  top: 6px;
  left: 6px;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  background: #0a84ff;
  color: #fff;
  font-size: 11px;
  font-weight: 700;
  display: flex;
  align-items: center;
  justify-content: center;
}
</style>
