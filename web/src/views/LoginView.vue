<script setup lang="ts">
/**
 * 登录页（阶段 4-C 第 1 项）
 *
 * 什么时候会看到它：局域网里的手机 / 另一台电脑打开本应用，且没有有效会话。
 * 在装应用的这台电脑上**永远看不到**——后端对本机回环自动签发 owner 会话
 * （见 server/src/http/session.ts 文件头），这是刻意的：要求主人先登录自己的电脑
 * 等于把「局域网安全」的代价强加给唯一不需要它的人。
 *
 * 一个必须说清的状态：`passwordAccounts === 0` 时，这个家里还没有任何账号设过口令，
 * 远程设备无论输什么都进不来。这时页面不能只说「口令不正确」（用户会一直重试），
 * 要直接告诉他「去电脑上设置口令」。
 */
import { computed, ref } from 'vue'
import ErrorBox from '../components/base/ErrorBox.vue'
import { login } from '../api/client'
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
}>()

const emit = defineEmits<{ done: [user: SessionUser] }>()

const username = ref('')
const password = ref('')
const submitting = ref(false)
const message = ref('')

const noAccount = computed(() => props.passwordAccounts === 0)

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
  submitting.value = true
  message.value = ''
  try {
    const { user } = await login(username.value.trim(), password.value)
    emit('done', user)
  } catch (err) {
    message.value = err instanceof Error ? err.message : String(err)
  } finally {
    submitting.value = false
  }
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
        这台电脑上还没有任何账号设置过口令，所以别的设备现在登录不进来。
        请到主机上点顶栏右侧的「账号」，给账号设一个口令。
      </ErrorBox>

      <label class="login-field">
        <span>用户名</span>
        <input
          v-model="username"
          type="text"
          autocomplete="username"
          autocapitalize="off"
          spellcheck="false"
          :disabled="submitting"
          :placeholder="noAccount ? '设好口令后再来' : '例如 owner'"
        />
      </label>

      <label class="login-field">
        <span>口令</span>
        <input
          v-model="password"
          type="password"
          autocomplete="current-password"
          :disabled="submitting"
          placeholder="口令区分大小写"
        />
      </label>

      <ErrorBox :text="message" />

      <button class="login-submit" type="submit" :disabled="submitting || noAccount">
        {{ submitting ? '登录中…' : '登录' }}
      </button>

      <p class="login-foot">
        口令只在这台设备与主机的局域网之间传输，不经过任何服务器；会话 30 天有效，
        可以在主机上随时把这台设备踢下线。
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

.login-foot {
  margin: 2px 0 0;
  color: var(--text-3);
  font-size: 11px;
  line-height: 1.6;
}
</style>
