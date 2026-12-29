<script setup lang="ts">
/**
 * 顶栏（阶段 4-4b 第二步）
 *
 * 外壳只负责品牌、布局和对外事件转发：
 *   - 资源状态摘要与浮层 → topbar/TopbarTaskStatus.vue
 *   - 右上角照片库切换下拉 → topbar/TopbarLibraryMenu.vue
 *   - 账号菜单 → topbar/TopbarUserMenu.vue
 *   - 设置齿轮留在本文件
 *
 * 为什么能整个搬出来：顶栏与 App 之间只有这些方向的交互（见 emit），没有一个需要
 * 双向绑定。反过来说，凡是需要「App 才知道」的东西都留在了 App：
 *   - `libraries` 与 `currentUser` 由 App 传入（库列表是切库 / 建的唯一真相）
 *   - 切库、建库、开设置、开认证、开导入弹窗、开失败清单 → emit 出去由 App 执行
 *   - 失败文案不在这里渲染：`.top-error` 浮层用的是 App 的 `syncError`，
 *     这里只把消息 `emit('error', msg)` 出去（空串表示清除）
 */
import type { LibraryInfo, SessionUser } from '../types'
import TopbarTaskStatus from './topbar/TopbarTaskStatus.vue'
import TopbarLibraryMenu from './topbar/TopbarLibraryMenu.vue'
import TopbarUserMenu from './topbar/TopbarUserMenu.vue'

defineProps<{
  /** 库切换下拉的数据源（App 持有，切库/删库后由 App 更新） */
  libraries: LibraryInfo[]
  /** 正在切换的目标库 id（null = 没在切）：切换期间禁用下拉，防连续点击互相覆盖 */
  switchingLibraryId: number | null
  /** 当前账号：只用来决定用户菜单里显示什么、「管理账号」显不显示（真正的权限在后端） */
  currentUser: SessionUser | null
}>()

const emit = defineEmits<{
  'pick-library': [id: number]
  'refresh-libraries': []
  'new-library': []
  'open-settings': []
  'open-auth': [lib: { id: number; name: string; account: string | null }]
  'open-import-progress': []
  'open-failures': []
  /** 用户菜单里的「修改密码」（弹窗宿主在 App） */
  'open-password': []
  /** 用户菜单里的「退出登录」（App 清会话并回登录页） */
  logout: []
  /** 顶栏发起的动作失败：App 写进 syncError 由浮层显示；空串 = 清除 */
  error: [message: string]
}>()
</script>

<template>
  <header class="topbar">
    <span class="brand">iCloud 本地库</span>

    <TopbarTaskStatus
      @open-settings="emit('open-settings')"
      @open-auth="emit('open-auth', $event)"
      @open-import-progress="emit('open-import-progress')"
      @open-failures="emit('open-failures')"
      @error="emit('error', $event)"
    />

    <span class="spacer" />

    <!-- P0 设计稿 §3：右上角库切换下拉（当前库名 ▾；切库 = 就地重建视图，不刷新整页） -->
    <TopbarLibraryMenu
      :libraries="libraries"
      :switching-library-id="switchingLibraryId"
      @pick-library="emit('pick-library', $event)"
      @refresh-libraries="emit('refresh-libraries')"
      @new-library="emit('new-library')"
    />

    <!-- 用户菜单：头像 + 昵称。管理台入口收进来（仅超管可见；前端只决定显不显示，
         真正的权限在后端——非超管调 /api/users 一律 403） -->
    <TopbarUserMenu
      :current-user="currentUser"
      @open-password="emit('open-password')"
      @logout="emit('logout')"
    />

    <!-- P0 设计稿 §3/§4：设置中心入口（齿轮） -->
    <button class="icon-btn" :title="'设置'" type="button" @click="emit('open-settings')">
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <circle cx="12" cy="12" r="3.2" stroke="currentColor" stroke-width="1.8" />
        <path
          d="M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.87-.34 1.7 1.7 0 0 0-1 1.55V21a2 2 0 1 1-4 0v-.09a1.7 1.7 0 0 0-1-1.55 1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.7 1.7 0 0 0 .34-1.87 1.7 1.7 0 0 0-1.55-1H3a2 2 0 1 1 0-4h.09a1.7 1.7 0 0 0 1.55-1 1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.7 1.7 0 0 0 1.87.34h.08a1.7 1.7 0 0 0 1-1.55V3a2 2 0 1 1 4 0v.09a1.7 1.7 0 0 0 1 1.55 1.7 1.7 0 0 0 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.7 1.7 0 0 0-.34 1.87v.08a1.7 1.7 0 0 0 1.55 1H21a2 2 0 1 1 0 4h-.09a1.7 1.7 0 0 0-1.55 1z"
          stroke="currentColor"
          stroke-width="1.8"
          stroke-linejoin="round"
        />
      </svg>
    </button>
  </header>
</template>

<style scoped>
.topbar {
  position: relative;
  display: flex;
  align-items: center;
  gap: 16px;
  height: 44px;
  padding: 0 16px;
  flex-shrink: 0;
  background: var(--bg-topbar);
  backdrop-filter: blur(20px);
  -webkit-backdrop-filter: blur(20px);
  z-index: 10;
}
.brand {
  font-size: 14px;
  font-weight: 600;
  letter-spacing: 0.3px;
}
.spacer {
  flex: 1;
}

/* 顶栏图标按钮（设置齿轮） */
.icon-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--text-1);
  cursor: pointer;
  transition:
    background 0.15s,
    color 0.15s,
    transform 0.15s;
}
.icon-btn:hover {
  background: var(--accent-soft);
  color: var(--accent-strong);
  transform: scale(1.05);
}
.icon-btn:focus-visible {
  outline: 2px solid var(--accent-strong);
  outline-offset: 2px;
}

/* 窄屏：顶栏保持一行，把「张照片 · 个视频」让位给状态摘要 */
@media (max-width: 760px) {
  .topbar {
    gap: 8px;
    padding: 0 10px;
  }
}
@media (prefers-reduced-motion: reduce) {
  .icon-btn {
    transition: none;
  }
  .icon-btn:hover {
    transform: none;
  }
}
</style>
