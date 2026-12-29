<script setup lang="ts">
/**
 * 顶栏 · 用户菜单
 *
 * 头像下拉里的账号信息、修改密码与退出登录；权限判断在后端，这里只渲染入口。
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import type { SessionUser } from '../../types'

const props = defineProps<{
  /** 当前账号：只用来决定用户菜单里显示什么（真正的权限在后端） */
  currentUser: SessionUser | null
}>()

const emit = defineEmits<{
  /** 用户菜单里的「修改密码」（弹窗宿主在 App） */
  'open-password': []
  /** 用户菜单里的「退出登录」（App 清会话并回登录页） */
  logout: []
}>()

/** 右上角用户菜单（头像 ▾） */
const userMenuOpen = ref(false)
const userMenuRoot = ref<HTMLElement | null>(null)

/** 显示用的名字：昵称优先，没有就退回登录账号 */
const userLabel = computed(() => props.currentUser?.nickname || props.currentUser?.username || '')

function toggleUserMenu(): void {
  userMenuOpen.value = !userMenuOpen.value
}

function openPassword(): void {
  userMenuOpen.value = false
  emit('open-password')
}

function doLogout(): void {
  userMenuOpen.value = false
  emit('logout')
}

function closeUserMenuOnOutsideClick(): void {
  userMenuOpen.value = false
}

onMounted(() => {
  document.addEventListener('pointerdown', closeUserMenuOnOutsideClick)
})

onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', closeUserMenuOnOutsideClick)
})
</script>

<template>
  <div ref="userMenuRoot" class="user-menu-wrap" @pointerdown.stop>
    <button
      class="user-trigger"
      type="button"
      :aria-expanded="userMenuOpen"
      :title="userLabel"
      @click="toggleUserMenu"
    >
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <circle cx="12" cy="8.2" r="3.4" stroke="currentColor" stroke-width="1.8" />
        <path
          d="M4.8 19.5c.7-3.4 3.6-5.3 7.2-5.3s6.5 1.9 7.2 5.3"
          stroke="currentColor"
          stroke-width="1.8"
          stroke-linecap="round"
        />
      </svg>
    </button>
    <div v-if="userMenuOpen" class="user-menu" role="menu">
      <div class="user-menu-head">
        <span class="user-menu-name">{{ userLabel }}</span>
        <span class="user-menu-account">{{ currentUser?.username }}</span>
      </div>
      <div class="user-menu-sep" aria-hidden="true" />
      <!-- 管理账号的入口在「设置 › 用户与照片库」（S4 并进去了）。
           这里不再留一个直达项：同一个页面有两个入口，改一处忘另一处
           就会出现「菜单还在、页面已经不在」的死链接。 -->
      <button class="user-menu-item" type="button" role="menuitem" @click="openPassword">修改密码</button>
      <div class="user-menu-sep" aria-hidden="true" />
      <button class="user-menu-item danger" type="button" role="menuitem" @click="doLogout">退出登录</button>
    </div>
  </div>
</template>

<style scoped>
.user-menu-wrap {
  position: relative;
}
.user-trigger {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  padding: 0;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--text-1);
  font: inherit;
  cursor: pointer;
  transition:
    background 0.15s,
    color 0.15s;
}
.user-trigger:hover,
.user-trigger[aria-expanded='true'] {
  background: var(--accent-soft);
  color: var(--accent-strong);
}
.user-menu {
  position: absolute;
  top: 36px;
  right: 0;
  z-index: 40;
  width: 200px;
  padding: 6px;
  border: 1px solid var(--border-card);
  border-radius: 11px;
  background: var(--bg-panel);
  box-shadow: var(--shadow);
}
.user-menu-head {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 8px 10px 7px;
}
.user-menu-name {
  overflow: hidden;
  color: var(--text-1);
  font-size: 13px;
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.user-menu-account {
  overflow: hidden;
  color: var(--text-3);
  font-size: 11px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.user-menu-sep {
  height: 1px;
  margin: 4px 6px;
  background: var(--border);
}
.user-menu-item {
  display: block;
  width: 100%;
  padding: 7px 10px;
  border: none;
  border-radius: 7px;
  background: transparent;
  color: var(--text-1);
  font: inherit;
  font-size: 12px;
  text-align: left;
  cursor: pointer;
}
.user-menu-item:hover {
  background: var(--bg-active);
}
.user-menu-item.danger {
  color: var(--danger);
}
.user-menu-item.danger:hover {
  background: color-mix(in srgb, var(--danger) 10%, transparent);
}
.user-trigger:focus-visible {
  outline: 2px solid var(--accent-strong);
  outline-offset: 2px;
}
.user-menu-item:focus-visible {
  outline: 2px solid var(--accent-strong);
  outline-offset: 1px;
}
</style>
