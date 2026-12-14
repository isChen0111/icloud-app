<script setup lang="ts">
/**
 * 管理台（阶段 4-C 第 2 项，超管专用）
 *
 * 存在的理由是「别退化」：单用户时代，库列表本来就是全局视图；加了账号体系以后，
 * 普通用户只看得到自己的库，所以超管需要一个地方回答三个问题——
 * 谁有账号、每个人的库是什么状态、谁现在在线。
 *
 * 三条克制（来自 §4.8）：
 *   ① 只显示库级聚合（照片数 / 占用 / 认证状态 / 最后同步），**不显示文件名**。
 *      超管能代为操作，没有翻看别人相册内容的正当需求；
 *   ② 不做「停用账号」：users 表没有 disabled_at 列。当前语义下「改密码」就是
 *      「强制该账号下线」——一个账号同一时刻只有一条会话，作废它就是下线；
 *   ③ 不代进别人的库：库作用域只认归属人，管理台到此为止。
 *
 * 没有「设备列表 / 踢下线」（S2 删除）：单会话模型下那两块失去意义——
 * 设备数只可能是 0 或 1，而「踢下线」等于「他自己在别处登录」。
 * 这里只保留「在线 / 不在线」，超管要判断的就是这个。
 */
import { computed, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import ErrorBox from '../components/base/ErrorBox.vue'
import ModalShell from '../components/base/ModalShell.vue'
import { Z } from '../utils/layers'
import { createUser, fetchUserLibraries, fetchUsers, updateUser, fetchSession } from '../api/client'
import type { AdminLibrary, AdminUser, SessionUser } from '../types'

/**
 * 当前账号自己取（而不是由 App 传 prop）。
 *
 * 理由是路由：这个页面是 `/admin` 的一个路由组件，App 通过 `<RouterView>` 渲染它，
 * 传 prop 要额外配 `route.props` 或 provide/inject。而「我是谁」本来就该问后端一次，
 * 顺带能在进入时判掉「不是超管」的情况——比在 App 里先判再渲染少一次往返。
 */
const currentUser = ref<SessionUser | null>(null)

const router = useRouter()

const users = ref<AdminUser[]>([])
const loading = ref(false)
const error = ref('')
const notice = ref('')

/** 展开的账号（只显示它的库） */
const expandedId = ref<number | null>(null)
const libsLoading = ref(false)
const userLibraries = ref<AdminLibrary[]>([])

/* ---------- 新建账号 ---------- */
const createOpen = ref(false)
const createForm = ref({ username: '', nickname: '', password: '' })
const creating = ref(false)
const createError = ref('')

/* ---------- 改密码 ---------- */
const passwordTarget = ref<AdminUser | null>(null)
const passwordValue = ref('')
const passwordBusy = ref(false)
const passwordError = ref('')

const isSelf = (u: AdminUser): boolean => currentUser.value?.id === u.id

/** 只用于展示。角色本身不接受修改——超管唯一，由数据库保证 */
const roleLabel = (u: { isSuper: boolean }): string => (u.isSuper ? '超管' : '成员')

/**
 * 前端校验（只是即时提示，真正的规则在后端 `validateUsername` / `validateNickname`）。
 *
 * 两条规则刻意不同：
 *   - 登录账号：字母或数字，2–20 位（要能在任何键盘上敲出来，不引入中文输入法歧义）
 *   - 用户名（昵称）：中文/字母/数字，≤16（给人看的）
 * 两端同一口径，这里先拦一道，用户不必等一次往返才知道「不能有下划线」。
 */
const USERNAME_RE = /^[A-Za-z0-9]{2,20}$/
const NICKNAME_RE = /^[\u4e00-\u9fa5A-Za-z0-9]{1,16}$/

function validateCreateForm(): string {
  const username = createForm.value.username.trim()
  if (!USERNAME_RE.test(username)) return '登录账号只能用字母或数字，2–20 位'
  const nickname = createForm.value.nickname.trim()
  if (nickname && !NICKNAME_RE.test(nickname)) return '用户名只能用中文、字母或数字，最多 16 个字'
  const password = createForm.value.password
  if (password.length < 6) return '密码至少 6 位'
  if (password.length > 64) return '密码不能超过 64 位'
  if (/\s/.test(password)) return '密码不能包含空格'
  return ''
}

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

async function load(): Promise<void> {
  loading.value = true
  error.value = ''
  try {
    const info = await fetchSession()
    currentUser.value = info.user
    if (!info.user || !info.user.isSuper) {
      // 不是超管：直接退回照片墙。留一个「无权限」的空页面没有意义——
      // 用户进不来这里是因为入口就没显示，能进来只可能是手敲了地址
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
  await loadLibraries(user)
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

/* ---------- 新建账号 ---------- */
function openCreate(): void {
  createForm.value = { username: '', nickname: '', password: '' }
  createError.value = ''
  createOpen.value = true
}

async function submitCreate(): Promise<void> {
  if (creating.value) return
  const invalid = validateCreateForm()
  if (invalid) {
    createError.value = invalid
    return
  }
  creating.value = true
  createError.value = ''
  try {
    const { user } = await createUser({
      username: createForm.value.username.trim(),
      // 留空 = 用登录账号兜底（后端同口径），界面上不出现无名用户
      nickname: createForm.value.nickname.trim() || undefined,
      password: createForm.value.password,
    })
    users.value = [...users.value, user]
    createOpen.value = false
    notice.value = `已创建账号「${user.username}」`
  } catch (err) {
    createError.value = err instanceof Error ? err.message : String(err)
  } finally {
    creating.value = false
  }
}

/* ---------- 改密码 ---------- */
function openPassword(user: AdminUser): void {
  passwordTarget.value = user
  passwordValue.value = ''
  passwordError.value = ''
}

async function submitPassword(): Promise<void> {
  const target = passwordTarget.value
  if (!target || passwordBusy.value) return
  if (!passwordValue.value) {
    passwordError.value = '请输入新密码'
    return
  }
  passwordBusy.value = true
  passwordError.value = ''
  try {
    const { user } = await updateUser(target.id, { password: passwordValue.value })
    users.value = users.value.map((u) => (u.id === user.id ? user : u))
    passwordTarget.value = null
    notice.value = isSelf(user) ? '密码已更新' : `「${user.username}」的密码已更新，那个账号需要重新登录`
  } catch (err) {
    passwordError.value = err instanceof Error ? err.message : String(err)
  } finally {
    passwordBusy.value = false
  }
}

onMounted(load)
</script>

<template>
  <div class="admin-page">
    <header class="admin-bar">
      <button class="admin-back" type="button" @click="router.push('/')">← 返回照片墙</button>
      <h1>账号与照片库</h1>
      <span class="admin-spacer" />
      <span v-if="currentUser" class="admin-me">
        {{ currentUser.nickname || currentUser.username }}
        <i>{{ roleLabel(currentUser) }}</i>
      </span>
      <!-- 退出登录在顶栏用户菜单里（管理台不再自备一个，同一动作不该有两个入口） -->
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
              {{ u.nickname || u.username }}
              <i v-if="u.nickname" class="user-login">@{{ u.username }}</i>
              <i v-if="isSelf(u)" class="user-self">你</i>
            </span>
            <span class="user-role" :class="u.isSuper ? 'owner' : 'member'">{{ roleLabel(u) }}</span>
            <span class="user-stats">
              <b>{{ u.libraryCount }}</b> 库
              <i v-if="u.online" class="user-online">在线</i>
            </span>
            <span class="user-login-time">上次登录 {{ whenText(u.lastLoginAt) }}</span>
            <span v-if="u.usesInitialPassword" class="user-warn">初始密码</span>
          </button>

          <!-- 展开区：库。用 v-if 而不是 CSS 折叠：库列表要按需加载 -->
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

            <div class="detail-actions">
              <button class="admin-ghost" type="button" @click="openPassword(u)">设置新密码</button>
            </div>
          </div>
        </li>
      </ul>

      <p class="admin-note">
        改密码会让那个账号立刻下线，需要用新密码重新登录。删除账号与「停用」暂未开放—— users
        表还没有「停用」状态，用改密码强制下线是这一版的做法。
      </p>
    </main>

    <!-- 新建账号 -->
    <ModalShell v-if="createOpen" :z="Z.modal" name="admin-create" @close="createOpen = false">
      <form class="admin-card" @submit.prevent="submitCreate">
        <h3>新建账号</h3>
        <label class="admin-field">
          <span>登录账号</span>
          <input
            v-model="createForm.username"
            :disabled="creating"
            placeholder="字母或数字，2–20 位"
            autocomplete="off"
          />
        </label>
        <label class="admin-field">
          <span>用户名（可选）</span>
          <input v-model="createForm.nickname" :disabled="creating" placeholder="昵称，留空用登录账号" />
        </label>
        <label class="admin-field">
          <span>密码</span>
          <input
            v-model="createForm.password"
            type="password"
            :disabled="creating"
            placeholder="至少 6 位，不含空格"
            autocomplete="new-password"
          />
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

    <!-- 设置新密码 -->
    <ModalShell v-if="passwordTarget" :z="Z.modal" name="admin-password" @close="passwordTarget = null">
      <form class="admin-card" @submit.prevent="submitPassword">
        <h3>给「{{ passwordTarget.nickname || passwordTarget.username }}」设置新密码</h3>
        <p class="admin-card-hint">
          保存后这个账号会立刻下线，需要用新密码重新登录。如果改的是你自己，当前这台会保留。
        </p>
        <label class="admin-field">
          <span>新密码</span>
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
.lib-list {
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

/* 「在线」：单会话下设备数只有 0/1，用一个点表达就够，不必写「1 台设备」 */
.user-online {
  margin-left: 6px;
  padding-left: 6px;
  border-left: 1px solid var(--border);
  color: #2c9c5a;
  font-size: 11px;
  font-style: normal;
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

.lib-row {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 7px 10px;
  border-radius: 8px;
  background: var(--bg-meta);
  font-size: 12px;
}

.lib-row + .lib-row {
  margin-top: 6px;
}

.lib-name {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 130px;
  font-weight: 600;
}

.lib-active {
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
.lib-sync {
  color: var(--text-2);
}

.lib-sync {
  margin-left: auto;
  color: var(--text-3);
  font-size: 11px;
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
