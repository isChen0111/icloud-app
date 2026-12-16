<script setup lang="ts">
/**
 * 登录页
 *
 * 什么时候会看到它：任何设备（包括运行服务的那台）打开本应用，且没有有效会话。
 * 没有「主机免登录」——浏览器不区分主机与别的设备，所有设备一律走这里。
 *
 * 三个状态必须分开呈现，下一步动作完全不同：
 *   ① 空白安装 → 创建管理员并设置密码
 *   ② 普通失败（账号或密码错）→ 红条，留在表单里重试
 *   ③ `SESSION_ACTIVE` → 这个号正在别处用着 → 换成「接管」确认，而不是一句红条：
 *      用户需要知道会退出哪台设备，再决定要不要继续
 */
import { computed, ref } from 'vue'
import ErrorBox from '../components/base/ErrorBox.vue'
import { deviceOfConflict, isSessionActive, login, setupInitialAdmin } from '../api/client'
import type { SessionUser } from '../types'

const props = defineProps<{
  setupRequired: boolean
  setupDefaults?: { username: string; nickname: string }
}>()
const emit = defineEmits<{ done: [user: SessionUser] }>()

const username = ref(props.setupDefaults?.username ?? 'admin')
const nickname = ref(props.setupDefaults?.nickname ?? '管理员')
const password = ref('')
const confirmPassword = ref('')
const submitting = ref(false)
const message = ref('')
/** 非空 = 正在等用户确认「让那台设备退出」 */
const conflictDevice = ref('')

const conflict = computed(() => conflictDevice.value !== '')

async function doLogin(force: boolean): Promise<void> {
  submitting.value = true
  message.value = ''
  conflictDevice.value = ''
  try {
    // 登录时不套用「只许字母数字」这类创建期校验：老账号可能不符合新规则，
    // 在这里拦下等于把人锁在门外，还只回一句「格式不对」。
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
    message.value = '请输入登录账号'
    return
  }
  if (!password.value) {
    message.value = '请输入密码'
    return
  }
  if (props.setupRequired) {
    if (!nickname.value.trim()) {
      message.value = '请输入用户名'
      return
    }
    if (password.value !== confirmPassword.value) {
      message.value = '两次输入的密码不一致'
      return
    }
    submitting.value = true
    try {
      const { user } = await setupInitialAdmin(username.value.trim(), nickname.value.trim(), password.value)
      emit('done', user)
    } catch (err) {
      message.value = err instanceof Error ? err.message : String(err)
    } finally {
      submitting.value = false
    }
    return
  }
  await doLogin(false)
}

/** 确认接管：密码已经在刚才那次请求里验过了，这里只是补一个 force */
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

      <p class="login-hint">
        {{ setupRequired ? '首次使用，请先创建管理员并设置登录密码。' : '登录后即可查看照片库。' }}
      </p>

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

      <template v-else-if="setupRequired">
        <label class="login-field">
          <span>登录账号</span>
          <input
            v-model="username"
            type="text"
            autocomplete="username"
            autocapitalize="off"
            spellcheck="false"
            :disabled="submitting"
            placeholder="字母或数字"
          />
        </label>

        <label class="login-field">
          <span>用户名</span>
          <input
            v-model="nickname"
            type="text"
            autocomplete="nickname"
            :disabled="submitting"
            placeholder="用于界面显示"
          />
        </label>

        <label class="login-field">
          <span>设置密码</span>
          <input
            v-model="password"
            type="password"
            autocomplete="new-password"
            :disabled="submitting"
            placeholder="至少 6 位"
          />
        </label>

        <label class="login-field">
          <span>确认密码</span>
          <input
            v-model="confirmPassword"
            type="password"
            autocomplete="new-password"
            :disabled="submitting"
            placeholder="再次输入密码"
          />
        </label>

        <ErrorBox :text="message" />

        <button class="login-submit" type="submit" :disabled="submitting">
          {{ submitting ? '正在创建…' : '创建管理员' }}
        </button>
      </template>

      <template v-else>
        <label class="login-field">
          <span>登录账号</span>
          <input
            v-model="username"
            type="text"
            autocomplete="username"
            autocapitalize="off"
            spellcheck="false"
            :disabled="submitting"
            placeholder="字母或数字"
          />
        </label>

        <label class="login-field">
          <span>密码</span>
          <input
            v-model="password"
            type="password"
            autocomplete="current-password"
            :disabled="submitting"
            placeholder="区分大小写"
          />
        </label>

        <ErrorBox :text="message" />

        <button class="login-submit" type="submit" :disabled="submitting">
          {{ submitting ? '登录中…' : '登录' }}
        </button>
      </template>

      <p class="login-foot">
        {{
          setupRequired
            ? '首次设置后会自动登录。忘记密码时，可在服务端运行 npm run admin:reset 重置。'
            : '登录状态保持 30 天。同一账号在别处登录时，会让你确认是否让之前的浏览器退出。'
        }}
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

/* 接管确认：这是「需要你决定」的提示，不是报错；不再套灰底/左边框，避免卡片里再嵌一层卡片 */
.login-conflict {
  padding: 2px 0 0;
}

.login-conflict-title {
  margin: 0 0 6px;
  font-size: 13px;
  font-weight: 600;
  color: var(--text-1);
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

/* 两个按钮等宽并排，视觉重量平衡（取消占半宽，不再被继续登录挤压） */
.login-submit--inline {
  flex: 1;
  margin-top: 0;
}

.login-ghost {
  flex: 1;
  height: 38px;
  padding: 0 12px;
  border: none;
  border-radius: 9px;
  background: var(--bg-field);
  color: var(--text-2);
  font-size: 13px;
  font-weight: 500;
  font-family: inherit;
  cursor: pointer;
}

.login-ghost:hover:not(:disabled) {
  background: var(--bg-field-hover);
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
