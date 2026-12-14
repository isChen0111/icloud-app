<script setup lang="ts">
/**
 * 登录页（阶段 4-C 第 1 项，S2 加「接管确认」与引导期提示）
 *
 * 什么时候会看到它：局域网里的手机 / 另一台电脑打开本应用，且没有有效会话。
 * 在主机的「引导期」（超管还没设口令）本机看的是 `SetupView`；设完口令之后本机
 * 也不会自动登录了，清掉 cookie 就会落到这里，输一次口令、之后 30 天免输。
 *
 * 三个状态必须分开呈现，它们的下一步动作完全不同：
 *   ① `needsSetup` → 这个家还没设过口令，谁远程都进不来 → 告诉用户「去电脑上设置」
 *   ② 普通失败（口令错）→ 红条，留在表单里重试
 *   ③ `SESSION_ACTIVE` → 这个号正在别处用着 → 换成「接管」确认，而不是一句红条：
 *      用户需要知道会踢掉哪台设备，再决定要不要继续
 */
import { computed, ref } from 'vue'
import ErrorBox from '../components/base/ErrorBox.vue'
import { deviceOfConflict, isSessionActive, login } from '../api/client'
import type { SessionUser } from '../types'

const props = defineProps<{
  /**
   * 已设口令的账号数（来自 GET /api/session）。
   *
   * `null` = 还不知道（后端未就绪，或会话刚失效还没重拉）。这个区分是必须的：
   * 早期传的是 `session?.passwordAccounts ?? 0`，把「不知道」当成「一个都没有」，
   * 于是本机登出后会显示「这台电脑上还没有任何账号设置过口令」——而它自己就是主机。
   */
  passwordAccounts: number | null
  /** 还在引导期（超管没设口令）：远程设备无论输什么都进不来 */
  needsSetup: boolean
}>()

const emit = defineEmits<{ done: [user: SessionUser] }>()

const username = ref('')
const password = ref('')
const submitting = ref(false)
const message = ref('')
/** 非空 = 正在等用户确认「挤掉这台设备」 */
const conflictDevice = ref('')

const noAccount = computed(() => props.needsSetup || props.passwordAccounts === 0)
const conflict = computed(() => conflictDevice.value !== '')

async function doLogin(force: boolean): Promise<void> {
  submitting.value = true
  message.value = ''
  conflictDevice.value = ''
  try {
    const { user } = await login(username.value.trim(), password.value, force)
    emit('done', user)
  } catch (err) {
    if (isSessionActive(err)) {
      // 不当作错误：这是「要你确认」而不是「失败了」，所以不进 message
      conflictDevice.value = deviceOfConflict(err)
    } else {
      message.value = err instanceof Error ? err.message : String(err)
    }
  } finally {
    submitting.value = false
  }
}

async function submit(): Promise<void> {
  if (submitting.value) return
  if (!username.value.trim()) {
    message.value = '请输入用户名'
    return
  }
  if (!password.value) {
    message.value = '请输入口令'
    return
  }
  await doLogin(false)
}

/** 确认接管：口令已经在刚才那次请求里验过了，这里只是补一个 force */
async function takeover(): Promise<void> {
  if (submitting.value) return
  await doLogin(true)
}
</script>

<template>
  <div class="login-page">
    <form class="login-card" @submit.prevent="submit">
      <div class="login-brand">
        <svg width="26" height="26" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="3" y="5" width="18" height="14" rx="3" stroke="currentColor" stroke-width="1.6" />
          <circle cx="8.6" cy="10.2" r="1.5" stroke="currentColor" stroke-width="1.6" />
          <path
            d="m4.5 17 4.6-4.6 3.2 3 2.4-2.3L19.5 17"
            stroke="currentColor"
            stroke-width="1.6"
            stroke-linejoin="round"
          />
        </svg>
        <span>iCloud 本地库</span>
      </div>

      <p class="login-hint">这台设备不是主机。用家里的账号登录，就能看自己的照片库。</p>

      <ErrorBox v-if="noAccount" tone="info" boxed>
        这台电脑上还没有设置过口令，所以别的设备现在登录不进来。
        请到主机上打开本应用，完成「设置一个口令」那一步。
      </ErrorBox>

      <!-- 接管确认：占位与原表单同样大，避免用户点「继续」时表单跳一下 -->
      <template v-if="conflict">
        <div class="login-conflict" role="alert">
          <p class="login-conflict-title">这个账号正在「{{ conflictDevice }}」上使用</p>
          <p class="login-conflict-body">
            继续登录会让那台设备退出。如果那台是你自己刚用过的，直接继续就行。
          </p>
          <div class="login-conflict-actions">
            <button class="login-ghost" type="button" :disabled="submitting" @click="conflictDevice = ''">
              取消
            </button>
            <button
              class="login-submit login-submit--inline"
              type="button"
              :disabled="submitting"
              @click="takeover"
            >
              {{ submitting ? '接管中…' : '继续登录' }}
            </button>
          </div>
        </div>
      </template>

      <template v-else>
        <label class="login-field">
          <span>用户名</span>
          <input
            v-model="username"
            type="text"
            autocomplete="username"
            autocapitalize="off"
            spellcheck="false"
            :disabled="submitting || noAccount"
            :placeholder="noAccount ? '设好口令后再来' : '主机上的账号名'"
          />
        </label>

        <label class="login-field">
          <span>口令</span>
          <input
            v-model="password"
            type="password"
            autocomplete="current-password"
            :disabled="submitting || noAccount"
            placeholder="口令区分大小写"
          />
        </label>

        <ErrorBox :text="message" />

        <button class="login-submit" type="submit" :disabled="submitting || noAccount">
          {{ submitting ? '登录中…' : '登录' }}
        </button>
      </template>

      <p class="login-foot">
        口令只在这台设备与主机的局域网之间传输，不经过任何服务器。会话 30 天有效；
        同一个账号同一时刻只在一台设备上登录，换设备登录时原来的那台会退出。
      </p>
    </form>
  </div>
</template>

<style scoped>
.login-page {
  display: grid;
  min-height: 100dvh;
  padding: 24px;
  place-items: safe center;
  background: var(--bg-page);
  color: var(--text-1);
}

.login-card {
  display: flex;
  flex-direction: column;
  gap: 12px;
  width: min(380px, 100%);
  padding: 28px 26px 22px;
  border: 1px solid var(--border);
  border-radius: 16px;
  background: var(--bg-panel);
  box-shadow: var(--shadow);
}

.login-brand {
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 15px;
  font-weight: 600;
}

.login-hint {
  margin: 0 0 4px;
  color: var(--text-2);
  font-size: 12px;
  line-height: 1.6;
}

.login-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 12px;
  color: var(--text-2);
}

.login-field input {
  height: 38px;
  padding: 0 12px;
  border: 1px solid var(--border);
  border-radius: 9px;
  background: var(--bg-field);
  color: var(--text-1);
  font-size: 13px;
  font-family: inherit;
  outline: none;
  transition:
    border-color 0.15s ease,
    background 0.15s ease;
}

.login-field input:focus {
  border-color: var(--accent);
  background: var(--bg-field-hover);
}

.login-field input:disabled {
  opacity: 0.6;
}

.login-submit {
  height: 38px;
  margin-top: 4px;
  border: none;
  border-radius: 9px;
  background: var(--accent);
  color: #fff;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
}

.login-submit:disabled {
  opacity: 0.55;
  cursor: default;
}

/* 接管确认：用 accent 左边框区分「需要你决定」与「出错了」 */
.login-conflict {
  padding: 12px 14px;
  border: 1px solid var(--border);
  border-left: 3px solid var(--accent);
  border-radius: 10px;
  background: var(--bg-field);
}

.login-conflict-title {
  margin: 0 0 6px;
  font-size: 13px;
  font-weight: 600;
}

.login-conflict-body {
  margin: 0;
  color: var(--text-2);
  font-size: 12px;
  line-height: 1.6;
}

.login-conflict-actions {
  display: flex;
  gap: 8px;
  margin-top: 12px;
}

.login-submit--inline {
  flex: 1;
  margin-top: 0;
}

.login-ghost {
  flex: 0 0 auto;
  height: 38px;
  padding: 0 16px;
  border: 1px solid var(--border);
  border-radius: 9px;
  background: transparent;
  color: var(--text-2);
  font-size: 13px;
  font-family: inherit;
  cursor: pointer;
}

.login-ghost:disabled {
  opacity: 0.55;
  cursor: default;
}

.login-foot {
  margin: 2px 0 0;
  color: var(--text-3);
  font-size: 11px;
  line-height: 1.6;
}
</style>
