<script setup lang="ts">
/**
 * 修改自己的密码（顶栏用户菜单 → 修改密码）
 *
 * 为什么单独一个组件而不是复用管理台的「设置新密码」：
 *   - 管理台那个是**超管给别人改**，不需要知道旧密码（他本来就有管理权）；
 *   - 这个是**本人改自己**，必须验旧密码。否则任何拿到未锁屏浏览器的人
 *     都能直接改掉密码，把真正的主人锁在门外。
 *
 * 前端校验只做「能不能提交」这一层（非空、两次一致、长度），
 * 真正的规则在后端 `validatePassword`——前端重复一份只会两边不一致。
 */
import { computed, ref } from 'vue'
import ErrorBox from './base/ErrorBox.vue'
import ModalShell from './base/ModalShell.vue'
import { changePassword } from '../api/client'
import { Z } from '../utils/layers'

const emit = defineEmits<{ done: []; close: [] }>()

const currentPassword = ref('')
const newPassword = ref('')
const confirmPassword = ref('')
const busy = ref(false)
const error = ref('')

/**
 * 两次输入是否一致。
 *
 * 用 computed 而不是提交时才判：提交时才发现不一致，用户还得把两次都重打一遍。
 * 留空时不算「不一致」——刚打开表单就飘一条红字很吵。
 */
const mismatch = computed(() => confirmPassword.value !== '' && newPassword.value !== confirmPassword.value)

const canSubmit = computed(
  () =>
    !busy.value &&
    currentPassword.value !== '' &&
    newPassword.value.length >= 6 &&
    newPassword.value === confirmPassword.value,
)

async function submit(): Promise<void> {
  if (!canSubmit.value) return
  busy.value = true
  error.value = ''
  try {
    await changePassword(currentPassword.value, newPassword.value)
    emit('done')
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <ModalShell :z="Z.modal" name="change-password" @close="emit('close')">
    <form class="pwd-card" @submit.prevent="submit">
      <h3>修改密码</h3>
      <p class="pwd-hint">改完后，这个账号在其它浏览器上的登录会失效，当前这台保留。</p>

      <label class="pwd-field">
        <span>当前密码</span>
        <input
          v-model="currentPassword"
          type="password"
          autocomplete="current-password"
          :disabled="busy"
          placeholder="验证是本人操作"
        />
      </label>

      <label class="pwd-field">
        <span>新密码</span>
        <input
          v-model="newPassword"
          type="password"
          autocomplete="new-password"
          :disabled="busy"
          placeholder="至少 6 位，不能有空格"
        />
      </label>

      <label class="pwd-field">
        <span>再输一次</span>
        <input
          v-model="confirmPassword"
          type="password"
          autocomplete="new-password"
          :disabled="busy"
          placeholder="确认新密码"
        />
      </label>

      <p v-if="mismatch" class="pwd-mismatch">两次输入的密码不一致</p>
      <ErrorBox :text="error" />

      <div class="pwd-actions">
        <button class="pwd-ghost" type="button" :disabled="busy" @click="emit('close')">取消</button>
        <button class="pwd-primary" type="submit" :disabled="!canSubmit">
          {{ busy ? '保存中…' : '保存' }}
        </button>
      </div>
    </form>
  </ModalShell>
</template>

<style scoped>
.pwd-card {
  display: flex;
  flex-direction: column;
  gap: 11px;
  width: min(380px, 92vw);
  padding: 20px 20px 16px;
  border-radius: 14px;
  background: var(--bg-panel);
  color: var(--text-1);
}

.pwd-card h3 {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
}

.pwd-hint {
  margin: 0;
  color: var(--text-2);
  font-size: 12px;
  line-height: 1.6;
}

.pwd-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
  color: var(--text-2);
  font-size: 12px;
}

.pwd-field input {
  height: 36px;
  padding: 0 11px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg-field);
  color: var(--text-1);
  font-size: 13px;
  font-family: inherit;
  outline: none;
}

.pwd-field input:focus {
  border-color: var(--accent);
}

.pwd-field input:disabled {
  opacity: 0.6;
}

.pwd-mismatch {
  margin: 0;
  color: #d05245;
  font-size: 12px;
}

.pwd-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 3px;
}

.pwd-ghost,
.pwd-primary {
  height: 34px;
  padding: 0 16px;
  border-radius: 8px;
  font-size: 13px;
  font-family: inherit;
  cursor: pointer;
}

.pwd-ghost {
  border: 1px solid var(--border);
  background: transparent;
  color: var(--text-2);
}

.pwd-primary {
  border: none;
  background: var(--accent);
  color: #fff;
  font-weight: 600;
}

.pwd-primary:disabled {
  opacity: 0.5;
  cursor: default;
}
</style>
