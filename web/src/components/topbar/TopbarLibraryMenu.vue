<script setup lang="ts">
/**
 * 顶栏 · 照片库切换下拉
 *
 * 只负责下拉开合与入口点击；库列表由 App 传入，切库/刷新列表/新建库通过 emit 交给宿主。
 */
import { computed, ref } from 'vue'
import { useTaskStore } from '../../stores/tasks'
import { selectedLibraryId } from '../../stores/librarySelection'
import type { LibraryInfo } from '../../types'

const props = defineProps<{
  /** 库切换下拉的数据源（App 持有，切库/删库后由 App 更新） */
  libraries: LibraryInfo[]
  /** 正在切换的目标库 id（null = 没在切）：切换期间禁用下拉，防连续点击互相覆盖 */
  switchingLibraryId: number | null
}>()

const emit = defineEmits<{
  'pick-library': [id: number]
  'refresh-libraries': []
  'new-library': []
}>()

const tasks = useTaskStore()
/** 右上角库切换下拉 */
const libMenuOpen = ref(false)

/** 当前库名与菜单 ✓ 同源（libraries + 本浏览器选中库），避免切换过程中两侧不一致 */
const currentLibraryName = computed(
  () =>
    props.libraries.find((l) => l.id === selectedLibraryId.value)?.name ??
    tasks.stats?.library?.name ??
    '照片库',
)
const switchingLibrary = computed(() => props.switchingLibraryId !== null)

function toggleLibMenu(): void {
  if (switchingLibrary.value) return
  libMenuOpen.value = !libMenuOpen.value
  // 每次展开都重拉：别处（设置中心导入、另一台设备切库）可能已经改过库列表
  if (libMenuOpen.value) emit('refresh-libraries')
}

function chooseLibrary(id: number): void {
  if (switchingLibrary.value) return
  libMenuOpen.value = false
  emit('pick-library', id)
}

function startNewLibrary(): void {
  libMenuOpen.value = false
  emit('new-library')
}
</script>

<template>
  <div class="lib-menu-wrap">
    <button
      class="lib-trigger"
      type="button"
      :aria-expanded="libMenuOpen"
      :disabled="switchingLibrary"
      :title="switchingLibrary ? '正在切换照片库…' : currentLibraryName"
      @click="toggleLibMenu"
    >
      <span class="lib-trigger-name">{{ switchingLibrary ? '切换中…' : currentLibraryName }}</span>
      <svg class="chev" :class="{ open: libMenuOpen }" viewBox="0 0 12 12" aria-hidden="true">
        <path d="m3 4.5 3 3 3-3" />
      </svg>
    </button>
    <div v-if="libMenuOpen" class="lib-menu" role="menu">
      <div class="lib-menu-label">照片库</div>
      <button
        v-for="lib in libraries"
        :key="lib.id"
        class="lib-item"
        :class="{ current: lib.id === selectedLibraryId, switching: switchingLibraryId === lib.id }"
        type="button"
        role="menuitem"
        :disabled="switchingLibrary"
        @click="chooseLibrary(lib.id)"
      >
        <span v-if="lib.id === selectedLibraryId" class="lib-check" aria-hidden="true">✓</span>
        <span class="lib-item-name">{{ switchingLibraryId === lib.id ? '切换中…' : lib.name }}</span>
      </button>
      <div class="lib-menu-sep" aria-hidden="true" />
      <button class="lib-item new" type="button" role="menuitem" @click="startNewLibrary">
        <span class="lib-plus" aria-hidden="true">+</span>
        新建照片库
      </button>
    </div>
  </div>
</template>

<style scoped>
.lib-menu-wrap {
  position: relative;
}
.lib-trigger {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  max-width: 180px;
  height: 30px;
  padding: 0 9px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: transparent;
  color: var(--text-1);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
  transition:
    background 0.15s,
    color 0.15s,
    border-color 0.15s;
}
.lib-trigger:hover,
.lib-trigger[aria-expanded='true'] {
  background: var(--accent-soft);
  border-color: var(--accent-strong);
  color: var(--accent-strong);
}
.lib-trigger:disabled {
  opacity: 0.75;
  cursor: default;
}
.lib-trigger:disabled:hover {
  background: transparent;
  border-color: var(--border);
  color: var(--text-1);
}
.lib-trigger-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.lib-trigger .chev {
  width: 11px;
  height: 11px;
  flex: 0 0 auto;
  fill: none;
  stroke: var(--text-2);
  stroke-width: 2;
  stroke-linecap: round;
  stroke-linejoin: round;
  transition: transform 0.15s;
}
.lib-trigger .chev.open {
  transform: rotate(180deg);
}
.lib-menu {
  position: absolute;
  top: 36px;
  right: 0;
  z-index: 40;
  width: 210px;
  padding: 8px;
  border: 1px solid var(--border-card);
  border-radius: 11px;
  background: var(--bg-panel);
  box-shadow: var(--shadow);
}
.lib-menu-label {
  padding: 4px 8px;
  color: var(--text-3);
  font-size: 11px;
  font-weight: 700;
}
.lib-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 8px 9px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--text-1);
  font: inherit;
  font-size: 13px;
  text-align: left;
  cursor: pointer;
  transition:
    background 0.15s,
    color 0.15s;
}
.lib-item:hover {
  color: var(--accent-strong);
}
.lib-item:disabled {
  opacity: 0.7;
  cursor: default;
}
.lib-item:disabled:hover {
  color: var(--text-1);
}
.lib-item.switching {
  color: var(--accent-strong);
}
/* 当前库：蓝色浅底 + 蓝色 ✓（唯一带底色的项，避免双底色） */
.lib-item.current {
  background: var(--accent-soft);
}
.lib-check {
  color: var(--accent-strong);
  font-weight: 700;
  width: 14px;
  flex: 0 0 auto;
}
.lib-item-name {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.lib-item.new {
  color: var(--accent-strong);
}
.lib-item.new:hover {
  color: var(--accent-ink);
}
.lib-plus {
  font-weight: 700;
  width: 14px;
  flex: 0 0 auto;
}
.lib-menu-sep {
  height: 1px;
  margin: 6px 0;
  background: var(--border);
}
.lib-trigger:focus-visible {
  outline: 2px solid var(--accent-strong);
  outline-offset: 2px;
}
.lib-item:focus-visible {
  outline: 2px solid var(--accent-strong);
  outline-offset: 1px;
}
@media (prefers-reduced-motion: reduce) {
  .lib-trigger .chev {
    transition: none;
  }
}
</style>
