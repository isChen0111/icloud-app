<script setup lang="ts">
/**
 * 视频迁移 · 确认弹窗
 *
 * 从 VideoMigrateDialog.vue 拆出：删云端原片前的知情确认与勾选门禁。
 * 勾选状态随弹窗开关自然重置（父级每次打开前重新挂载）。
 */
import { ref } from 'vue'
import { formatBytes } from '../../utils/format'

defineProps<{
  okIdsCount: number
  okBytes: number
  pendingCount: number
}>()

const emit = defineEmits<{
  cancel: []
  confirm: []
}>()

const consent = ref(false)
</script>

<template>
  <div class="mv-confirm-layer" role="presentation">
    <div class="mv-confirm" role="dialog" aria-modal="true" aria-label="确认迁移">
      <h3>迁移 {{ okIdsCount }} 个视频？</h3>
      <ul>
        <li>将删除 iCloud 上的 {{ okIdsCount }} 个原片，合计 {{ formatBytes(okBytes) }}</li>
        <li>删的是<b>云端</b>那一份；本机这份搬进本地导入目录后继续保留，随时能看</li>
        <li>搬到本机 <b>本地导入目录</b> 的拍摄日期子目录，文件名与拍摄时间不变</li>
        <li>本地导入目录里的现有文件不会被覆盖或改名</li>
        <li v-if="pendingCount > 0">
          另有 <b>{{ pendingCount }}</b> 项需处理，本次不迁移
        </li>
      </ul>
      <div class="mv-warnbox">
        删除后会进入 iCloud「最近删除」，30 天内仍占空间。空间要等你在 iCloud 端清空「最近删除」后才释放，
        本应用不会代你清空。
      </div>
      <label class="mv-consent">
        <input v-model="consent" type="checkbox" />
        我知道删除后需要自己去 iCloud 清空「最近删除」
      </label>
      <div class="mv-confirm-actions">
        <button class="ui-btn" type="button" @click="emit('cancel')">取消</button>
        <button class="ui-btn ui-btn-primary" type="button" :disabled="!consent" @click="emit('confirm')">
          开始迁移
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* 确认 */
.mv-confirm-layer {
  position: absolute;
  inset: 0;
  display: grid;
  place-items: center;
  background: rgb(0 0 0 / 28%);
}
.mv-confirm {
  width: min(460px, calc(100% - 40px));
  padding: 20px 20px 16px;
  border: 1px solid var(--border-card);
  border-radius: 14px;
  background: var(--bg-panel);
  box-shadow: 0 20px 60px rgb(0 0 0 / 22%);
}
.mv-confirm h3 {
  margin: 0 0 12px;
  font-size: 14px;
  font-weight: 700;
  color: var(--text-1);
}
.mv-confirm ul {
  margin: 0;
  padding-left: 18px;
  font-size: 11.5px;
  line-height: 1.75;
  color: var(--text-2);
}
.mv-warnbox {
  margin-top: 14px;
  padding: 10px 12px;
  border: 1px solid var(--warn-line);
  border-radius: 8px;
  background: var(--warn-soft);
  color: var(--warn);
  font-size: 11px;
  line-height: 1.65;
}
.mv-consent {
  display: flex;
  align-items: flex-start;
  gap: 7px;
  margin-top: 14px;
  font-size: 11.5px;
  color: var(--text-2);
  line-height: 1.5;
}
.mv-consent input {
  accent-color: var(--accent);
}
.mv-confirm-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 16px;
}
</style>
