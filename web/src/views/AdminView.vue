<script setup lang="ts">
/**
 * 管理台（阶段 4-C 第 2 项，超管专用）
 *
 * 存在的理由是「别退化」：单用户时代，库列表本来就是全局视图；加了账号体系以后，
 * 普通用户只看得到自己的库，所以超管需要一个地方回答三个问题——
 * 谁有账号、每个人的库是什么状态、哪些设备还登录着。
 *
 * 三条克制（来自 §4.8）：
 *   ① 只显示库级聚合（照片数 / 占用 / 认证状态 / 最后同步），**不显示文件名**。
 *      超管能代为操作，没有翻看别人相册内容的正当需求；
 *   ② 不做「停用账号」：users 表没有 disabled_at 列。当前语义下「改口令」就是
 *      「强制该用户所有设备下线」——改口令会顺手删掉他除当前设备外的所有会话；
 *   ③ 不代进别人的库：本轮的库作用域只认「归属或成员」，管理台到此为止。
 */
import { computed, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import ErrorBox from '../components/base/ErrorBox.vue'
import ModalShell from '../components/base/ModalShell.vue'
import ConfirmDialog from '../components/ConfirmDialog.vue'
import { Z } from '../utils/layers'
import {
  createUser,
  fetchUserDevices,
  fetchUserLibraries,
  fetchUsers,
  revokeUserDevice,
  updateUser,
  fetchSession,
  logout as logoutApi,
} from '../api/client'
import type { AdminLibrary, AdminUser, DeviceInfo, SessionUser } from '../types'

/**
 * 当前账号自己取（而不是由 App 传 prop）。
 *
 * 理由是路由：这个页面是 `/admin` 的一个路由组件，App 通过 `<RouterView>` 渲染它，
 * 传 prop 要额外配 `route.props` 或 provide/inject。而「我是谁」本来就该问后端一次，
 * 顺带能在进入时判掉「不是超管」的情况——比在 App 里先判再渲染少一次往返。
 */
const currentUser = ref<SessionUser | null>(null)

/**
 * 本次请求是否来自本机回环。
 *
 * 本机永远免登录：登出会删掉当前会话，但下一次请求没有 cookie、来源是 127.0.0.1，
 * 后端又会自动以 owner 签发一条——刷新一下照片墙就回来了。所以「退出登录」在本机
 * 是个假按钮，不能给（详见 `server/src/http/session.ts` 的钩子顺序）。
 */
const isLocal = ref(false)

const emit = defineEmits<{ logout: [] }>()

const router = useRouter()

const users = ref<AdminUser[]>([])
const loading = ref(false)
const error = ref('')
const notice = ref('')

/** 展开的账号（同时显示它的库与设备） */
const expandedId = ref<number | null>(null)
const libsLoading = ref(false)
const userLibraries = ref<AdminLibrary[]>([])
const devices = ref<DeviceInfo[]>([])
const devicesLoading = ref(false)

/* ---------- 新建账号 ---------- */
const createOpen = ref(false)
const createForm = ref({ username: '', displayName: '', password: '', role: 'member' as 'owner' | 'member' })
const creating = ref(false)
const createError = ref('')

/* ---------- 改口令 ---------- */
const passwordTarget = ref<AdminUser | null>(null)
const passwordValue = ref('')
const passwordBusy = ref(false)
const passwordError = ref('')

/* ---------- 踢下线确认 ---------- */
const kickTarget = ref<{ user: AdminUser; device: DeviceInfo } | null>(null)
const kicking = ref(false)

const isSelf = (u: AdminUser): boolean => currentUser.value?.id === u.id

const roleLabel = (role: 'owner' | 'member'): string => (role === 'owner' ? '超管' : '成员')

const authLabel = (s: AdminLibrary['authStatus']): string =>
  s === 'authed' ? '已链接 iCloud' : s === 'expired' ? '会话过期' : '未链接'

/** 字节 → GB / MB，与顶栏同一口径（管理台不显示 TB，家用库到不了） */
function sizeText(bytes: number): string {
  if (!bytes) return '0 MB'
  const gb = bytes / 1024 ** 3
  if (gb >= 1) return `${gb.toFixed(1)} GB`
  return `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`
}

function whenText(iso: string | null): string {
  if (!iso) return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`
}

/** 设备名：UA 只取「系统 + 浏览器」能读懂的那几段，猜不出来就原样截断 */
function deviceName(ua: string | null): string {
  if (!ua) return '未知设备'
  const os = /iPhone|iPad|Android|Mac OS X|Windows|Linux/.exec(ua)?.[0] ?? ''
  const browser = /Edg\/|Chrome\/|Firefox\/|Safari\//.exec(ua)?.[0]?.replace('/', ' ') ?? ''
  const label = [os, browser].filter(Boolean).join(' · ')
  return label || ua.slice(0, 40)
}

async function load(): Promise<void> {
  loading.value = true
  error.value = ''
  try {
    const info = await fetchSession()
    currentUser.value = info.user
    isLocal.value = info.local
    if (!info.user || info.user.role !== 'owner') {
      // 不是超管：直接退回照片墙。留一个「无权限」的空页面没有意义——
      // 用户进不来这里是因为入口就没显示，能进来只可能是手敲了地址或账号被降级
      error.value = '只有超管可以管理账号'
      void router.replace('/')
      return
    }
    users.value = (await fetchUsers()).users
  } catch (err) {
    const text = err instanceof Error ? err.message : String(err)
    // 403 不是「出错」而是「你不该在这里」：直接退回照片墙，避免留一个空页面
    if (text.includes('403') || text.includes('超管')) {
      void router.replace('/')
      return
    }
    error.value = text
  } finally {
    loading.value = false
  }
}

async function toggleExpand(user: AdminUser): Promise<void> {
  if (expandedId.value === user.id) {
    expandedId.value = null
    return
  }
  expandedId.value = user.id
  userLibraries.value = []
  devices.value = []
  await Promise.all([loadLibraries(user), loadDevices(user)])
}

async function loadLibraries(user: AdminUser): Promise<void> {
  libsLoading.value = true
  try {
    userLibraries.value = (await fetchUserLibraries(user.id)).libraries
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err)
  } finally {
    libsLoading.value = false
  }
}

async function loadDevices(user: AdminUser): Promise<void> {
  devicesLoading.value = true
  try {
    devices.value = (await fetchUserDevices(user.id)).devices
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err)
  } finally {
    devicesLoading.value = false
  }
}

/* ---------- 新建账号 ---------- */
function openCreate(): void {
  createForm.value = { username: '', displayName: '', password: '', role: 'member' }
  createError.value = ''
  createOpen.value = true
}

async function submitCreate(): Promise<void> {
  if (creating.value) return
  if (!createForm.value.username.trim()) {
    createError.value = '请输入用户名'
    return
  }
  creating.value = true
  createError.value = ''
  try {
    const { user } = await createUser({
      username: createForm.value.username.trim(),
      displayName: createForm.value.displayName.trim() || undefined,
      // 空口令 = 不设口令（只能在本机使用）；这是合法状态，不是「忘了填」
      password: createForm.value.password || undefined,
      role: createForm.value.role,
    })
    users.value = [...users.value, user]
    createOpen.value = false
    notice.value = `已创建账号「${user.username}」${user.hasPassword ? '' : '（未设口令，只能在主机上使用）'}`
  } catch (err) {
    createError.value = err instanceof Error ? err.message : String(err)
  } finally {
    creating.value = false
  }
}

/* ---------- 改角色 ---------- */
async function toggleRole(user: AdminUser): Promise<void> {
  const next = user.role === 'owner' ? 'member' : 'owner'
  error.value = ''
  try {
    const { user: updated } = await updateUser(user.id, { role: next })
    users.value = users.value.map((u) => (u.id === updated.id ? updated : u))
    notice.value = `「${updated.username}」现在是${roleLabel(updated.role)}`
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err)
  }
}

/* ---------- 改口令 ---------- */
function openPassword(user: AdminUser): void {
  passwordTarget.value = user
  passwordValue.value = ''
  passwordError.value = ''
}

async function submitPassword(): Promise<void> {
  const target = passwordTarget.value
  if (!target || passwordBusy.value) return
  if (!passwordValue.value) {
    passwordError.value = '请输入新口令'
    return
  }
  passwordBusy.value = true
  passwordError.value = ''
  try {
    const { user } = await updateUser(target.id, { password: passwordValue.value })
    users.value = users.value.map((u) => (u.id === user.id ? user : u))
    passwordTarget.value = null
    notice.value = isSelf(user)
      ? '口令已更新，其它设备已下线'
      : `「${user.username}」的口令已更新，他/她的其它设备已下线`
  } catch (err) {
    passwordError.value = err instanceof Error ? err.message : String(err)
  } finally {
    passwordBusy.value = false
  }
}

/* ---------- 踢下线 ---------- */
function askKick(user: AdminUser, device: DeviceInfo): void {
  kickTarget.value = { user, device }
}

async function confirmKick(): Promise<void> {
  const target = kickTarget.value
  if (!target || kicking.value) return
  kicking.value = true
  try {
    devices.value = (await revokeUserDevice(target.user.id, target.device.key)).devices
    // 自己的其它设备被踢不影响当前会话；只有「踢掉当前这台」才会把自己请出去
    if (target.device.current && isSelf(target.user)) {
      emit('logout')
      return
    }
    notice.value = '已把这台设备踢下线'
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err)
  } finally {
    kicking.value = false
    kickTarget.value = null
  }
}

async function doLogout(): Promise<void> {
  try {
    await logoutApi()
  } catch {
    // 登出失败（后端已不可达）也要回到登录页：会话是否真的作废由后端决定，
    // 前端留在主界面只会让用户看到一片 401
  }
  emit('logout')
}

const kickDescription = computed(() => {
  const t = kickTarget.value
  if (!t) return ''
  const name = deviceName(t.device.userAgent)
  return `「${t.user.username}」的这台设备（${name}）需要重新登录才能继续访问。`
})

onMounted(load)
</script>

<template>
  <div class="admin-page">
    <header class="admin-bar">
      <button class="admin-back" type="button" @click="router.push('/')">← 返回照片墙</button>
      <h1>账号与设备</h1>
      <span class="admin-spacer" />
      <span v-if="currentUser" class="admin-me">
        {{ currentUser.displayName || currentUser.username }}
        <i>{{ roleLabel(currentUser.role) }}</i>
      </span>
      <!-- 本机不给登出：删掉的会话会被下一次请求的自动签发补回来，刷新即恢复 -->
      <button v-if="!isLocal" class="admin-ghost" type="button" @click="doLogout">退出登录</button>
      <button class="admin-primary" type="button" @click="openCreate">新建账号</button>
    </header>

    <main class="admin-body">
      <ErrorBox :text="error" boxed />
      <ErrorBox v-if="notice" tone="info">{{ notice }}</ErrorBox>

      <p v-if="loading" class="admin-empty">正在读取账号…</p>
      <p v-else-if="users.length === 0" class="admin-empty">还没有账号。</p>

      <ul v-else class="user-list">
        <li v-for="u in users" :key="u.id" class="user-row">
          <button class="user-head" type="button" @click="toggleExpand(u)">
            <span class="user-caret" :class="{ open: expandedId === u.id }">›</span>
            <span class="user-name">
              {{ u.displayName || u.username }}
              <i v-if="u.displayName" class="user-login">@{{ u.username }}</i>
              <i v-if="isSelf(u)" class="user-self">你</i>
            </span>
            <span class="user-role" :class="u.role">{{ roleLabel(u.role) }}</span>
            <span class="user-stats">
              <b>{{ u.libraryCount }}</b> 库 · <b>{{ u.deviceCount }}</b> 设备
            </span>
            <span class="user-login-time">上次登录 {{ whenText(u.lastLoginAt) }}</span>
            <span v-if="!u.hasPassword" class="user-warn">未设口令</span>
          </button>

          <!-- 展开区：库 + 设备。用 v-if 而不是 CSS 折叠：设备列表要按需加载 -->
          <div v-if="expandedId === u.id" class="user-detail">
            <section class="detail-block">
              <h2>照片库</h2>
              <p v-if="libsLoading" class="detail-empty">读取中…</p>
              <p v-else-if="userLibraries.length === 0" class="detail-empty">这个账号还没有照片库。</p>
              <ul v-else class="lib-list">
                <li v-for="lib in userLibraries" :key="lib.id" class="lib-row">
                  <span class="lib-name">
                    {{ lib.name }}
                    <i v-if="lib.active" class="lib-active">当前</i>
                  </span>
                  <span class="lib-state" :class="lib.authStatus">{{ authLabel(lib.authStatus) }}</span>
                  <span class="lib-counts">
                    {{ lib.photos }} 照片 · {{ lib.videos }} 视频 · {{ sizeText(lib.totalBytes) }}
                  </span>
                  <span class="lib-sync">同步于 {{ whenText(lib.lastSyncAt) }}</span>
                </li>
              </ul>
            </section>

            <section class="detail-block">
              <h2>登录设备</h2>
              <p v-if="devicesLoading" class="detail-empty">读取中…</p>
              <p v-else-if="devices.length === 0" class="detail-empty">没有登录中的设备。</p>
              <ul v-else class="dev-list">
                <li v-for="d in devices" :key="d.key" class="dev-row">
                  <span class="dev-name">
                    {{ deviceName(d.userAgent) }}
                    <i v-if="d.current" class="dev-current">这台</i>
                  </span>
                  <span class="dev-time">最近 {{ whenText(d.lastSeenAt) }}</span>
                  <span class="dev-expire">到期 {{ whenText(d.expiresAt) }}</span>
                  <!-- 本机这条踢不动：踢掉后下一个请求就会自动重签，等于没踢 -->
                  <button
                    v-if="!(d.current && isLocal)"
                    class="dev-kick"
                    type="button"
                    @click="askKick(u, d)"
                  >
                    踢下线
                  </button>
                  <span v-else class="dev-kick-muted">本机免登录</span>
                </li>
              </ul>
            </section>

            <div class="detail-actions">
              <button class="admin-ghost" type="button" @click="openPassword(u)">设置新口令</button>
              <button class="admin-ghost" type="button" @click="toggleRole(u)">
                {{ u.role === 'owner' ? '降为成员' : '升为超管' }}
              </button>
            </div>
          </div>
        </li>
      </ul>

      <p class="admin-note">
        改口令会让该账号在其它设备上立即下线。删除账号与「停用」暂未开放——
        当前还没有给账号加「停用」状态，用改口令强制下线是这一版的做法。
      </p>
    </main>

    <!-- 新建账号 -->
    <ModalShell v-if="createOpen" :z="Z.modal" name="admin-create" @close="createOpen = false">
      <form class="admin-card" @submit.prevent="submitCreate">
        <h3>新建账号</h3>
        <label class="admin-field">
          <span>用户名</span>
          <input v-model="createForm.username" :disabled="creating" placeholder="登录时用，可中文" />
        </label>
        <label class="admin-field">
          <span>显示名（可选）</span>
          <input v-model="createForm.displayName" :disabled="creating" placeholder="在照片库卡片上显示" />
        </label>
        <label class="admin-field">
          <span>口令（可选）</span>
          <input
            v-model="createForm.password"
            type="password"
            :disabled="creating"
            placeholder="留空则只能在主机上使用"
          />
        </label>
        <label class="admin-field">
          <span>角色</span>
          <select v-model="createForm.role" :disabled="creating">
            <option value="member">成员（只能看自己的库）</option>
            <option value="owner">超管（能管理账号）</option>
          </select>
        </label>
        <ErrorBox :text="createError" />
        <div class="admin-actions">
          <button class="admin-ghost" type="button" :disabled="creating" @click="createOpen = false">
            取消
          </button>
          <button class="admin-primary" type="submit" :disabled="creating">
            {{ creating ? '创建中…' : '创建' }}
          </button>
        </div>
      </form>
    </ModalShell>

    <!-- 设置新口令 -->
    <ModalShell v-if="passwordTarget" :z="Z.modal" name="admin-password" @close="passwordTarget = null">
      <form class="admin-card" @submit.prevent="submitPassword">
        <h3>给「{{ passwordTarget.displayName || passwordTarget.username }}」设置新口令</h3>
        <p class="admin-card-hint">
          保存后，这个账号在其它设备上的登录会立即失效；正在使用的这台如果就是他本人，会保留。
        </p>
        <label class="admin-field">
          <span>新口令</span>
          <input v-model="passwordValue" type="password" :disabled="passwordBusy" placeholder="至少 6 位" />
        </label>
        <ErrorBox :text="passwordError" />
        <div class="admin-actions">
          <button class="admin-ghost" type="button" :disabled="passwordBusy" @click="passwordTarget = null">
            取消
          </button>
          <button class="admin-primary" type="submit" :disabled="passwordBusy">
            {{ passwordBusy ? '保存中…' : '保存' }}
          </button>
        </div>
      </form>
    </ModalShell>

    <!-- 踢下线确认 -->
    <ConfirmDialog
      v-if="kickTarget"
      title="把这台设备踢下线？"
      :desc="kickDescription"
      confirm-text="踢下线"
      @confirm="confirmKick"
      @cancel="kickTarget = null"
    />
  </div>
</template>

<style scoped>
.admin-page {
  display: flex;
  flex-direction: column;
  height: 100%;
  overflow: hidden;
  background: var(--bg-page);
  color: var(--text-1);
}

.admin-bar {
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  gap: 12px;
  padding: 10px 18px;
  border-bottom: 1px solid var(--border);
  background: var(--bg-topbar);
  backdrop-filter: blur(20px);
}

.admin-bar h1 {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
}

.admin-spacer {
  flex: 1;
}

.admin-back,
.admin-ghost,
.admin-primary {
  height: 30px;
  padding: 0 12px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--bg-field);
  color: var(--text-1);
  font-size: 12px;
  font-family: inherit;
  cursor: pointer;
}

.admin-back {
  border: none;
  background: none;
  color: var(--text-2);
  padding-left: 0;
}

.admin-back:hover,
.admin-ghost:hover {
  background: var(--bg-field-hover);
}

.admin-primary {
  border-color: transparent;
  background: var(--accent);
  color: #fff;
  font-weight: 600;
}

.admin-primary:disabled,
.admin-ghost:disabled {
  opacity: 0.55;
  cursor: default;
}

.admin-me {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: var(--text-2);
  font-size: 12px;
}

.admin-me i {
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--bg-active);
  color: var(--accent);
  font-size: 10px;
  font-style: normal;
}

.admin-body {
  flex: 1;
  min-height: 0;
  padding: 18px;
  overflow-y: auto;
}

.admin-empty,
.detail-empty {
  margin: 6px 0;
  color: var(--text-3);
  font-size: 12px;
}

.user-list,
.lib-list,
.dev-list {
  margin: 0;
  padding: 0;
  list-style: none;
}

.user-row {
  margin-bottom: 8px;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--bg-panel);
  overflow: hidden;
}

.user-head {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  padding: 11px 14px;
  border: none;
  background: none;
  color: inherit;
  font-family: inherit;
  font-size: 13px;
  text-align: left;
  cursor: pointer;
}

.user-head:hover {
  background: var(--bg-hover);
}

.user-caret {
  color: var(--text-3);
  transition: transform 0.15s ease;
}

.user-caret.open {
  transform: rotate(90deg);
}

.user-name {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 150px;
  font-weight: 600;
}

.user-login,
.user-self {
  color: var(--text-3);
  font-size: 11px;
  font-style: normal;
  font-weight: 400;
}

.user-self {
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--bg-meta);
  color: var(--text-2);
}

.user-role {
  padding: 1px 7px;
  border-radius: 999px;
  background: var(--bg-meta);
  color: var(--text-2);
  font-size: 11px;
}

.user-role.owner {
  background: var(--bg-active);
  color: var(--accent);
}

.user-stats {
  color: var(--text-2);
  font-size: 12px;
}

.user-stats b {
  color: var(--text-1);
}

.user-login-time {
  margin-left: auto;
  color: var(--text-3);
  font-size: 11px;
}

.user-warn {
  padding: 1px 7px;
  border-radius: 999px;
  background: rgb(208 82 69 / 12%);
  color: #d05245;
  font-size: 11px;
}

.user-detail {
  padding: 4px 14px 14px 36px;
  border-top: 1px solid var(--border);
}

.detail-block {
  margin-top: 12px;
}

.detail-block h2 {
  margin: 0 0 6px;
  color: var(--text-2);
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.02em;
}

.lib-row,
.dev-row {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 7px 10px;
  border-radius: 8px;
  background: var(--bg-meta);
  font-size: 12px;
}

.lib-row + .lib-row,
.dev-row + .dev-row {
  margin-top: 6px;
}

.lib-name {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 130px;
  font-weight: 600;
}

.lib-active,
.dev-current {
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--bg-active);
  color: var(--accent);
  font-size: 10px;
  font-style: normal;
  font-weight: 400;
}

.lib-state {
  color: var(--text-3);
  font-size: 11px;
}

.lib-state.authed {
  color: #2c9c5a;
}

.lib-counts,
.lib-sync,
.dev-time,
.dev-expire {
  color: var(--text-2);
}

.lib-sync,
.dev-expire {
  margin-left: auto;
  color: var(--text-3);
  font-size: 11px;
}

.dev-name {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 170px;
  font-weight: 600;
}

.dev-kick {
  height: 24px;
  padding: 0 9px;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: transparent;
  color: #d05245;
  font-size: 11px;
  font-family: inherit;
  cursor: pointer;
}

.dev-kick:hover {
  background: rgb(208 82 69 / 10%);
}

/* 本机那条设备：不给按钮，用等宽虚线占位，避免同一行右侧参差不齐 */
.dev-kick-muted {
  display: inline-flex;
  align-items: center;
  height: 24px;
  padding: 0 6px;
  border: 1px dashed var(--border);
  border-radius: 7px;
  color: var(--text-3);
  font-size: 11px;
  white-space: nowrap;
}

.detail-actions {
  display: flex;
  gap: 8px;
  margin-top: 14px;
}

.admin-note {
  margin: 18px 2px 0;
  color: var(--text-3);
  font-size: 11px;
  line-height: 1.7;
}

.admin-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  width: min(380px, 100%);
  padding: 20px 20px 16px;
  border: 1px solid var(--border);
  border-radius: 14px;
  background: var(--bg-panel);
  box-shadow: 0 20px 60px rgb(0 0 0 / 24%);
}

.admin-card h3 {
  margin: 0;
  font-size: 14px;
}

.admin-card-hint {
  margin: 0;
  color: var(--text-2);
  font-size: 11px;
  line-height: 1.6;
}

.admin-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
  color: var(--text-2);
  font-size: 12px;
}

.admin-field input,
.admin-field select {
  height: 34px;
  padding: 0 10px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg-field);
  color: var(--text-1);
  font-size: 12px;
  font-family: inherit;
  outline: none;
}

.admin-field input:focus,
.admin-field select:focus {
  border-color: var(--accent);
}

.admin-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 4px;
}
</style>
