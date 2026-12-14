<script setup lang="ts">
/**
 * 首次设置口令（引导期，只在本机出现）
 *
 * 为什么需要这一页：超管账号是首启自动建的、**不设口令**（见后端 bootstrap.ts），
 * 而口令机制的入口必须有人来按第一下。如果本机也要求登录，那就没有任何人能登录——
 * 应用会在首启锁死自己。
 *
 * 另一个选择是「首启随机生成一个口令」：用户既不知道、也没法在界面上改，
 * 只能翻日志或改数据库。当场取一个他自己记得的，比随机串好一百倍。
 *
 * 这一页只在本机渲染，且后端 `POST /api/session/setup` 也只认本机回环——
 * 否则局域网里先打开页面的人就能把这个家唯一的超管账号据为己有，
 * 整套权限模型从那一刻起就是假的。
 */
import { computed, ref } from 'vue'
import ErrorBox from '../components/base/ErrorBox.vue'
import { setup } from '../api/client'
import type { SessionUser } from '../types'

const emit = defineEmits<{ done: [user: SessionUser] }>()

const password = ref('')
const confirm = ref('')
const submitting = ref(false)
const message = ref('')

/** 与后端 validatePassword 的下限对齐（前端只做提示，真正的判定在后端） */
const MIN_LENGTH = 8
const longEnough = computed(() => password.value.length >= MIN_LENGTH)
const matches = computed(() => password.value === confirm.value)

async function submit(): Promise<void> {
  if (submitting.value) return
  if (!longEnough.value) {
    message.value = `口令至少 ${MIN_LENGTH} 位`
    return
  }
  if (!matches.value) {
    message.value = '两次输入的口令不一样'
    return
  }
  submitting.value = true
  message.value = ''
  try {
    const { user } = await setup(password.value)
    emit('done', user)
  } catch (err) {
    message.value = err instanceof Error ? err.message : String(err)
  } finally {
    submitting.value = false
  }
}
</script>

<template>
  <div class="setup-page">
    <form class="setup-card" @submit.prevent="submit">
      <div class="setup-brand">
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

      <h1 class="setup-title">设置一个口令</h1>
      <p class="setup-hint">
        这是这台电脑上的管理员账号。设好之后，你的手机、平板才能用同一个口令登录进来。
        口令只有你能改，忘了需要在这台电脑上跑一条命令重置。
      </p>

      <label class="setup-field">
        <span>口令（至少 {{ MIN_LENGTH }} 位）</span>
        <input
          v-model="password"
          type="password"
          autocomplete="new-password"
          :disabled="submitting"
          placeholder="建议用一句只有你记得的话"
        />
      </label>

      <label class="setup-field">
        <span>再输一遍</span>
        <input
          v-model="confirm"
          type="password"
          autocomplete="new-password"
          :disabled="submitting"
          placeholder="确认没有打错"
        />
      </label>

      <ErrorBox :text="message" />

      <button class="setup-submit" type="submit" :disabled="submitting">
        {{ submitting ? '设置中…' : '设好，进入照片库' }}
      </button>

      <p class="setup-foot">
        口令只保存在这台电脑上（scrypt 哈希），不经过任何服务器。设好之后本机会记住 30 天，
        日常打开不需要每次输入。
      </p>
    </form>
  </div>
</template>

<style scoped>
.setup-page {
  display: grid;
  min-height: 100dvh;
  padding: 24px;
  place-items: safe center;
  background: var(--bg-page);
  color: var(--text-1);
}

.setup-card {
  display: flex;
  flex-direction: column;
  gap: 12px;
  width: min(400px, 100%);
  padding: 28px 26px 22px;
  border: 1px solid var(--border);
  border-radius: 16px;
  background: var(--bg-panel);
  box-shadow: var(--shadow);
}

.setup-brand {
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 15px;
  font-weight: 600;
}

.setup-title {
  margin: 6px 0 0;
  font-size: 17px;
  font-weight: 600;
}

.setup-hint {
  margin: 0 0 4px;
  color: var(--text-2);
  font-size: 12px;
  line-height: 1.7;
}

.setup-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 12px;
  color: var(--text-2);
}

.setup-field input {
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

.setup-field input:focus {
  border-color: var(--accent);
  background: var(--bg-field-hover);
}

.setup-field input:disabled {
  opacity: 0.6;
}

.setup-submit {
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

.setup-submit:disabled {
  opacity: 0.55;
  cursor: default;
}

.setup-foot {
  margin: 2px 0 0;
  color: var(--text-3);
  font-size: 11px;
  line-height: 1.6;
}
</style>
