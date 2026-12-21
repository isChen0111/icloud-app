<script setup lang="ts">
/**
 * 设置中心 · 用户与照片库页（S4，2026-12-14）
 *
 * 由 `views/AdminView.vue`（708 行独立页面）迁入并改造。两件事值得写清楚：
 *
 * **为什么搬进设置页而不是留一个 /admin 路由**
 * 管理台原来是一个独立页面：自带标题栏、自带「返回照片墙」、顶栏还要为它让位
 * （`v-if="route.name !== 'admin'"`）。但它和设置页其余四页共享同一件事——
 * 「这台机器上有哪些账号、各自的库是什么样」。为了它多养一条路由、多一套页面骨架，
 * 换来的只是「打开时照片墙被整页替换」。搬进来之后它就是一个普通标签页。
 *
 * **三条克制（承自 AdminView，S4 未变）**
 *   ① 只显示库级聚合（照片数 / 占用 / 认证状态 / 最后同步），**不显示文件名**。
 *      超管能代为操作，没有翻看别人相册内容的正当需求；
 *   ② 不做「停用账号」：users 表没有 disabled_at 列。当前语义下「改密码」就是
 *      「强制该账号下线」——一个账号同一时刻只有一条会话，作废它就是下线；
 *   ③ 不代进别人的库：库作用域只认归属人，管理台到此为止。
 *
 * 没有「设备列表 / 踢下线」（S2 删除）：单会话模型下那两块失去意义——
 * 设备数只可能是 0 或 1，而「踢下线」等于「他自己在别处登录」。
 * 这里只保留「在线 / 不在线」，超管要判断的就是这个。
 *
 * **删账号为什么按钮不由前端自己保证安全**：`DELETE /api/users/:id` 在后端
 * 强制「有库且没确认转库 → 409」。这里把有库的用户做成「转走再删」两步式，
 * 但即使哪天这里被改坏，后端仍会拦。前端文案见 `utils/deleteAccountCopy.ts`。
 */
import { computed, onMounted, ref } from 'vue'
import ErrorBox from '../base/ErrorBox.vue'
import ModalShell from '../base/ModalShell.vue'
import { Z } from '../../utils/layers'
import {
  createUser,
  deleteUser,
  fetchSession,
  fetchUserLibraries,
  fetchUsers,
  transferLibrary,
  updateUser,
} from '../../api/client'
import { deleteAccountCopy } from '../../utils/deleteAccountCopy'
import { transferLibraryCopy } from '../../utils/transferLibraryCopy'
import { formatBytes } from '../../utils/format'
import type { AdminLibrary, AdminUser, SessionUser } from '../../types'

/**
 * 当前账号自己取（而不是由父级传 prop）。
 *
 * 理由是「我是谁」本来就该问后端一次，顺带能在进入时判掉「不是超管」的情况。
 * 迁进设置页之后这仍然是本页自己的事：父级（SettingsView）不需要知道谁在登录，
 * 它只需要决定**侧栏那一项显不显示**（那由 App 传 currentUser 决定）。
 */
const currentUser = ref<SessionUser | null>(null)

const users = ref<AdminUser[]>([])
const loading = ref(false)
const error = ref('')
const notice = ref('')
/** 非超管（或没登录）时的就地拒绝：比整页空白多一句真话 */
const forbidden = ref(false)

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

/* ---------- 删账号 ---------- */
const deleteTarget = ref<AdminUser | null>(null)
/** 目标名下的库（弹窗要列出具名清单，所以单独取一次） */
const deleteLibs = ref<Array<{ id: number; name: string }>>([])
const deleteLibsLoading = ref(false)
const deleting = ref(false)
const deleteError = ref('')

/* ---------- 转移库归属（S6） ---------- */
/**
 * 转移要同时盯住「哪个库」和「它现在的主人」：弹窗里两句文案都要用到主人名字，
 * 目标候选也要按「不等于现主人」过滤。只存库的话，切账号后文案会串。
 */
const transferTarget = ref<{ lib: AdminLibrary; owner: AdminUser } | null>(null)
const transferToId = ref<number | null>(null)
const transferring = ref(false)
const transferError = ref('')

/** 目标候选：除了现主人，其他账号都行（含超管自己） */
const transferCandidates = computed(() => users.value.filter((u) => u.id !== transferTarget.value?.owner.id))

const transferCopy = computed(() => {
  const t = transferTarget.value
  const to = users.value.find((u) => u.id === transferToId.value)
  if (!t || !to) return null
  return transferLibraryCopy({
    libraryName: t.lib.name,
    fromName: t.owner.nickname || t.owner.username,
    toName: to.nickname || to.username,
    toUsername: to.username,
    photos: t.lib.photos,
    videos: t.lib.videos,
    totalBytes: t.lib.totalBytes,
  })
})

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
  forbidden.value = false
  try {
    const info = await fetchSession()
    currentUser.value = info.user
    if (!info.user || !info.user.isSuper) {
      // 不是超管：侧栏那一项本来就不该显示，能走到这里只可能是手敲了地址或权限被撤。
      // 留一句真话，别留一屏空白。
      forbidden.value = true
      return
    }
    users.value = (await fetchUsers()).users
  } catch (err) {
    const text = err instanceof Error ? err.message : String(err)
    // 403 不是「出错」而是「你不该在这里」：与 forbidden 同一处理
    if (text.includes('403') || text.includes('超管')) {
      forbidden.value = true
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

/* ---------- 删账号 ---------- */
/**
 * 打开删除弹窗。
 *
 * 有库的账号要在弹窗里给出**具名清单**，所以先拉一次库列表——
 * 只用 `libraryCount` 的话文案只能写「有 3 个库」，用户没法判断
 * 「这 3 个是不是我想要的」。这一步失败不阻塞弹窗：清单取不到就退回只报数量，
 * 删除动作本身仍由后端的 409 兜底。
 */
async function openDelete(user: AdminUser): Promise<void> {
  deleteTarget.value = user
  deleteError.value = ''
  deleteLibs.value = []
  if (user.libraryCount > 0) {
    deleteLibsLoading.value = true
    try {
      const res = await fetchUserLibraries(user.id)
      deleteLibs.value = res.libraries.map((l) => ({ id: l.id, name: l.name }))
    } catch {
      // 清单拿不到不影响主流程（后端会再校验一次）
      deleteLibs.value = []
    } finally {
      deleteLibsLoading.value = false
    }
  }
}

const deleteCopy = computed(() => {
  const t = deleteTarget.value
  if (!t) return null
  return deleteAccountCopy(
    {
      displayName: t.nickname || t.username,
      username: t.username,
      libraryCount: t.libraryCount,
      totalBytes: t.totalBytes,
      online: t.online,
    },
    deleteLibs.value.map((l) => l.name),
  )
})

/**
 * 执行删除。
 *
 * `transferLibraries` 只在**确实有库**时传 true：没库的账号传了也没意义，
 * 而万一哪天后端把「无库 + transferLibraries」当成错误输入，这一句会让它变成噪音。
 */
async function submitDelete(): Promise<void> {
  const target = deleteTarget.value
  if (!target || deleting.value) return
  deleting.value = true
  deleteError.value = ''
  try {
    const res = await deleteUser(target.id, {
      transferLibraries: target.libraryCount > 0 ? true : undefined,
    })
    users.value = users.value.filter((u) => u.id !== target.id)
    deleteTarget.value = null
    notice.value =
      res.transferred.length > 0
        ? `已删除账号「${res.deleted}」，${res.transferred.length} 个库已转到你名下`
        : `已删除账号「${res.deleted}」`
    // 转过来的库要出现在「照片库管理」里，但那一页由父级持有列表；
    // 这里只报「变了」，由父级决定重拉（与 CloudDiffTab 的 changed 同一边界）
    if (res.transferred.length > 0) emit('libraries-changed')
  } catch (err) {
    deleteError.value = err instanceof Error ? err.message : String(err)
  } finally {
    deleting.value = false
  }
}

const emit = defineEmits<{
  /**
   * 删账号可能把库转到当前超管名下（一键转库）。本页只知道自己的用户列表，
   * 照片库列表在父级（SettingsView）——所以只报「变了」，重拉的责任留在那边。
   */
  'libraries-changed': []
}>()

/* ---------- 转移库归属（S6） ---------- */
/**
 * 打开转移弹窗。
 *
 * 默认目标取「第一个候选」而不是空：候选本来就不多（一台机器几个账号），
 * 先选中一个能让文案立刻完整可读；用户改选即改文案，不会误以为「不选也能确认」。
 *
 * 只有一个账号时必须显式说一句：否则弹窗因为「没有候选」根本不渲染，
 * 点按钮会变成一个**静默无反应**的动作，比报错更让人困惑。
 */
function openTransfer(lib: AdminLibrary, owner: AdminUser): void {
  if (transferCandidates.value.length === 0) {
    notice.value = '这台机器只有这一个账号，没有可以接手的人。先新建一个账号，再转移。'
    return
  }
  transferTarget.value = { lib, owner }
  transferError.value = ''
  transferToId.value = transferCandidates.value[0]?.id ?? null
}

/** 转移按钮的提示语：两件「点了也没用」的情况都在这里说清，按钮本身照常显示 */
function transferHint(lib: AdminLibrary): string {
  if (users.value.length < 2) return '这台机器只有一个账号，没有可以接手的人'
  return '把这个库转到另一个账号名下（不移动任何文件，该库有任务在跑时后端会提示稍后再试）'
}

async function submitTransfer(): Promise<void> {
  const t = transferTarget.value
  const to = users.value.find((u) => u.id === transferToId.value)
  if (!t || !to || transferring.value) return
  transferring.value = true
  transferError.value = ''
  try {
    await transferLibrary(t.lib.id, to.id)
    transferTarget.value = null
    // 两侧的「库数 / 占用」都变了：重拉一次比在本地加减更不容易算错
    users.value = (await fetchUsers()).users
    // 展开的还是原主人时，它的库列表要跟着刷新（被转走的那个应该消失）
    if (expandedId.value === t.owner.id) await loadLibraries(t.owner)
    notice.value = `「${t.lib.name}」已转到「${to.nickname || to.username}」名下`
    // 库列表本身在父级（照片库管理页），这里同样只报「变了」
    emit('libraries-changed')
  } catch (err) {
    transferError.value = err instanceof Error ? err.message : String(err)
  } finally {
    transferring.value = false
  }
}

onMounted(load)
</script>

<template>
  <div class="users-tab">
    <div class="tab-head">
      <h2 class="tab-title">用户与照片库</h2>
      <button class="ui-btn ui-btn-primary" type="button" :disabled="forbidden" @click="openCreate">
        新建账号
      </button>
    </div>
    <p class="tab-sub">
      每个账号只看得到自己的照片库。这里能看谁有账号、各自有哪些库、谁在线；改密码会让那个账号立刻下线。
    </p>

    <ErrorBox :text="error" boxed />
    <ErrorBox v-if="notice" tone="info">{{ notice }}</ErrorBox>

    <!-- 非超管：说真话，不摆一屏空白 -->
    <p v-if="forbidden" class="tab-empty">
      只有超级管理员可以管理账号。你仍然可以在「照片库管理」里管理自己的库。
    </p>
    <p v-else-if="loading" class="tab-empty">正在读取账号…</p>
    <p v-else-if="users.length === 0" class="tab-empty">还没有账号。</p>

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
            <template v-if="u.totalBytes > 0"> · {{ formatBytes(u.totalBytes) }}</template>
            <i v-if="u.online" class="user-online">在线</i>
          </span>
          <span class="user-login-time">上次登录 {{ whenText(u.lastLoginAt) }}</span>
          <span v-if="u.usesInitialPassword" class="user-warn">初始密码</span>
        </button>

        <!-- 展开区：库。用 v-if 而不是 CSS 折叠：库列表要按需加载 -->
        <div v-if="expandedId === u.id" class="user-detail">
          <section class="detail-block">
            <h3>照片库</h3>
            <p v-if="libsLoading" class="detail-empty">读取中…</p>
            <p v-else-if="userLibraries.length === 0" class="detail-empty">这个账号还没有照片库。</p>
            <ul v-else class="lib-list">
              <li v-for="lib in userLibraries" :key="lib.id" class="lib-row">
                <span class="lib-name">
                  {{ lib.name }}
                </span>
                <span class="lib-state" :class="lib.authStatus">{{ authLabel(lib.authStatus) }}</span>
                <span class="lib-counts">
                  {{ lib.photos }} 照片 · {{ lib.videos }} 视频 · {{ formatBytes(lib.totalBytes) }}
                </span>
                <span class="lib-sync">同步于 {{ whenText(lib.lastSyncAt) }}</span>
                <!-- 多库运行时没有全局激活库限制；仅当该库有任务/扫描在途时后端会 409。
                     只有一个账号时也不给点（没有接手人），提示语说明原因。 -->
                <button
                  class="ui-btn lib-transfer"
                  type="button"
                  :disabled="users.length < 2"
                  :title="transferHint(lib)"
                  @click="openTransfer(lib, u)"
                >
                  转移
                </button>
              </li>
            </ul>
          </section>

          <div class="detail-actions">
            <button class="ui-btn" type="button" @click="openPassword(u)">设置新密码</button>
            <!-- 超管与自己不提供删除：两个都是后端硬拒的分支，按钮不显示比点了报错好 -->
            <button
              v-if="!u.isSuper && !isSelf(u)"
              class="ui-btn ui-btn-danger"
              type="button"
              @click="openDelete(u)"
            >
              删除账号{{ u.libraryCount > 0 ? `（含 ${u.libraryCount} 个库转给你）` : '' }}
            </button>
          </div>
        </div>
      </li>
    </ul>

    <p class="tab-note">
      改密码会让那个账号立刻下线，需要用新密码重新登录。没有「停用账号」——
      表里还没有这个状态，用改密码强制下线是这一版的做法。
    </p>

    <!-- 新建账号 -->
    <ModalShell v-if="createOpen" :z="Z.modal" name="users-create" @close="createOpen = false">
      <form class="card" @submit.prevent="submitCreate">
        <h3>新建账号</h3>
        <label class="field">
          <span>登录账号</span>
          <input
            v-model="createForm.username"
            :disabled="creating"
            placeholder="字母或数字，2–20 位"
            autocomplete="off"
          />
        </label>
        <label class="field">
          <span>用户名（可选）</span>
          <input v-model="createForm.nickname" :disabled="creating" placeholder="昵称，留空用登录账号" />
        </label>
        <label class="field">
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
        <div class="actions">
          <button class="ui-btn" type="button" :disabled="creating" @click="createOpen = false">取消</button>
          <button class="ui-btn ui-btn-primary" type="submit" :disabled="creating">
            {{ creating ? '创建中…' : '创建' }}
          </button>
        </div>
      </form>
    </ModalShell>

    <!-- 设置新密码 -->
    <ModalShell v-if="passwordTarget" :z="Z.modal" name="users-password" @close="passwordTarget = null">
      <form class="card" @submit.prevent="submitPassword">
        <h3>给「{{ passwordTarget.nickname || passwordTarget.username }}」设置新密码</h3>
        <p class="card-hint">
          保存后这个账号会立刻下线，需要用新密码重新登录。如果改的是你自己，当前这台会保留。
        </p>
        <label class="field">
          <span>新密码</span>
          <input v-model="passwordValue" type="password" :disabled="passwordBusy" placeholder="至少 6 位" />
        </label>
        <ErrorBox :text="passwordError" />
        <div class="actions">
          <button class="ui-btn" type="button" :disabled="passwordBusy" @click="passwordTarget = null">
            取消
          </button>
          <button class="ui-btn ui-btn-primary" type="submit" :disabled="passwordBusy">
            {{ passwordBusy ? '保存中…' : '保存' }}
          </button>
        </div>
      </form>
    </ModalShell>

    <!-- 删除账号 -->
    <ModalShell
      v-if="deleteTarget && deleteCopy"
      :z="Z.modal"
      name="users-delete"
      @close="deleteTarget = null"
    >
      <div class="card" role="alertdialog" aria-modal="true">
        <h3>{{ deleteCopy.title }}</h3>
        <p class="card-hint">{{ deleteCopy.body }}</p>

        <!-- 库的去向：这一段是删账号最容易误解的地方，单独成块而不是混在正文里 -->
        <div v-if="deleteCopy.libraryNote" class="lib-handover">
          <p>{{ deleteCopy.libraryNote }}</p>
          <p v-if="deleteLibsLoading" class="handover-loading">正在读取库名…</p>
          <ul v-else-if="deleteCopy.libraryNames.length > 0" class="handover-list">
            <li v-for="name in deleteCopy.libraryNames" :key="name">{{ name }}</li>
          </ul>
        </div>

        <p v-if="deleteCopy.onlineNote" class="card-warn">{{ deleteCopy.onlineNote }}</p>

        <ErrorBox :text="deleteError" />
        <div class="actions">
          <button class="ui-btn" type="button" :disabled="deleting" @click="deleteTarget = null">取消</button>
          <button class="ui-btn ui-btn-danger" type="button" :disabled="deleting" @click="submitDelete">
            {{ deleting ? '处理中…' : deleteCopy.confirmText }}
          </button>
        </div>
      </div>
    </ModalShell>
    <!-- 转移库归属（S6）：文案全在 transferLibraryCopy 里，这里只摆放 -->
    <ModalShell
      v-if="transferTarget && transferCopy"
      :z="Z.modal"
      name="users-transfer"
      @close="transferTarget = null"
    >
      <form class="card" @submit.prevent="submitTransfer">
        <h3>{{ transferCopy.title }}</h3>
        <p class="card-hint">{{ transferCopy.body }}</p>
        <label class="field">
          <span>转到哪个账号</span>
          <select v-model.number="transferToId" :disabled="transferring">
            <option v-for="c in transferCandidates" :key="c.id" :value="c.id">
              {{ c.nickname || c.username }}{{ c.nickname ? `（@${c.username}）` : '' }}
            </option>
          </select>
        </label>
        <p class="card-hint">{{ transferCopy.consequence }}</p>
        <ErrorBox :text="transferError" />
        <div class="actions">
          <button class="ui-btn" type="button" :disabled="transferring" @click="transferTarget = null">
            取消
          </button>
          <button
            class="ui-btn ui-btn-primary"
            type="submit"
            :disabled="transferring || transferToId === null"
          >
            {{ transferring ? '转移中…' : transferCopy.confirmText }}
          </button>
        </div>
      </form>
    </ModalShell>
  </div>
</template>

<style scoped>
.users-tab {
  color: var(--text-1);
}

/* 面板标题：与其余四页同一口径（15px 标题 + 一行副标题） */
.tab-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 12px;
}
.tab-title {
  margin: 0;
  font-size: 15px;
  font-weight: 700;
}
.tab-sub {
  margin: 3px 0 14px;
  color: var(--text-2);
  font-size: 12px;
  line-height: 1.6;
}
.tab-empty {
  margin: 6px 0;
  color: var(--text-3);
  font-size: 12px;
}
.tab-note {
  margin: 18px 2px 0;
  color: var(--text-3);
  font-size: 11px;
  line-height: 1.7;
}

/* 按钮基础样式由全局 web/src/styles/ui.css 提供 */

.user-list,
.lib-list {
  margin: 0;
  padding: 0;
  list-style: none;
}
.user-row {
  margin-bottom: 8px;
  border: 1px solid var(--border-card);
  border-radius: 10px;
  background: var(--surface-card);
  overflow: hidden;
}
.user-head {
  display: flex;
  /* 允许换行：这一行有「名字 / 角色 / 库数 / 在线 / 上次登录 / 初始密码」六段，
     设置面板内容区只有 ~620px，窄屏下硬排一行会把「上次登录」挤出窗口。
     换行后它落到第二行，仍然靠右（margin-left:auto），信息不丢。 */
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 10px;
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
  background: var(--surface-soft);
}
.user-head:focus-visible {
  outline: 2px solid var(--accent-strong);
  outline-offset: -2px;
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
  background: var(--accent-soft);
  color: var(--accent-ink);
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
  border-left: 1px solid var(--border-card);
  color: var(--ok);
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
  background: color-mix(in srgb, var(--danger) 10%, transparent);
  color: var(--danger);
  font-size: 11px;
}

.user-detail {
  padding: 4px 14px 14px 36px;
  border-top: 1px solid var(--border-soft);
}
.detail-block {
  margin-top: 12px;
}
.detail-block h3 {
  margin: 0 0 6px;
  color: var(--text-2);
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.02em;
}
.detail-empty {
  margin: 6px 0;
  color: var(--text-3);
  font-size: 12px;
}
.lib-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px 12px;
  padding: 7px 10px;
  border: 1px solid var(--border-soft);
  border-radius: 8px;
  background: var(--surface-soft);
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
  background: var(--accent-soft);
  color: var(--accent-ink);
  font-size: 10px;
  font-style: normal;
  font-weight: 400;
}
.lib-state {
  color: var(--text-3);
  font-size: 11px;
}
.lib-state.authed {
  color: var(--ok);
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
/* 转移按钮：库行里的轻量动作，按钮基础外观来自全局 .ui-btn */
.lib-transfer {
  flex: 0 0 auto;
}
.detail-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 14px;
}

/* 弹窗卡片 */
.card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  width: min(420px, 100%);
  padding: 20px 20px 16px;
  border: 1px solid var(--border-card);
  border-radius: 14px;
  background: var(--bg-panel);
  box-shadow: 0 20px 60px rgb(0 0 0 / 22%);
}
.card h3 {
  margin: 0;
  font-size: 14px;
  font-weight: 700;
}
.card-hint {
  margin: 0;
  color: var(--text-2);
  font-size: 11.5px;
  line-height: 1.6;
}
.card-warn {
  margin: 0;
  padding: 8px 10px;
  border: 1px solid color-mix(in srgb, var(--danger) 22%, transparent);
  border-radius: 8px;
  background: color-mix(in srgb, var(--danger) 8%, transparent);
  color: var(--danger);
  font-size: 11px;
  line-height: 1.6;
}
.field {
  display: flex;
  flex-direction: column;
  gap: 5px;
  color: var(--text-2);
  font-size: 11.5px;
}
.field input,
.field select {
  height: 32px;
  padding: 0 10px;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: var(--bg-panel);
  color: var(--text-1);
  font-size: 12px;
  font-family: inherit;
  outline: none;
}
.field input:focus-visible,
.field select:focus-visible {
  border-color: var(--accent-strong);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent-strong) 15%, transparent);
}
.field input:disabled,
.field select:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}
.actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 4px;
}

/* 库的去向：与正文分开成块，因为这是删账号唯一容易被误解的地方 */
.lib-handover {
  padding: 10px 12px;
  border: 1px solid var(--border-soft);
  border-radius: 10px;
  background: var(--surface-soft);
  color: var(--text-2);
  font-size: 11px;
  line-height: 1.65;
}
.lib-handover p {
  margin: 0;
}
.handover-loading {
  margin-top: 6px;
  color: var(--text-3);
}
.handover-list {
  margin: 7px 0 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}
.handover-list li {
  padding: 2px 8px;
  border: 1px solid var(--border-card);
  border-radius: 999px;
  background: var(--bg-panel);
  color: var(--text-1);
  font-size: 11px;
}

@media (max-width: 640px) {
  .user-detail {
    padding-left: 14px;
  }
  .user-login-time {
    margin-left: 0;
  }
  .lib-name {
    min-width: 0;
  }
  .lib-sync {
    margin-left: 0;
  }
  .lib-row {
    gap: 6px 10px;
  }
  .detail-actions {
    flex-direction: column;
    align-items: stretch;
  }
  .detail-actions .ui-btn {
    width: 100%;
  }
  .actions {
    flex-wrap: wrap;
  }
}

@media (prefers-reduced-motion: reduce) {
  .user-caret {
    transition: none;
  }
}
</style>
