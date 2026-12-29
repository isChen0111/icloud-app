<script setup lang="ts">
/**
 * 删除照片库确认弹窗
 *
 * 从 LibsTab.vue 拆出：负责「同时删除照片根目录」勾选与二次确认的本地交互，
 * 真正的删除请求与列表更新仍由父级执行（通过 confirm 事件传回 removePhotos）。
 */
import { computed, ref } from 'vue'
import { deleteDialogCopy } from '../../../utils/deleteDialogCopy'
import type { LibraryInfo } from '../../../types'
import ModalShell from '../../base/ModalShell.vue'
import ErrorBox from '../../base/ErrorBox.vue'
import { Z } from '../../../utils/layers'

const props = defineProps<{
  lib: LibraryInfo
  deleting: boolean
  error: string
}>()

const emit = defineEmits<{
  close: []
  confirm: [removePhotos: boolean]
}>()

/** 「同时删除照片根目录」默认不勾选（R-21：安全默认值，每次打开弹窗重置） */
const removePhotos = ref(false)
/** 勾选删照片后的二次确认：第一次点「删除」只做武装，第二次才真正执行 */
const photoConfirmArmed = ref(false)

/**
 * 删库弹窗的文案（按来源分述）。
 *
 * 判断逻辑抽在 `utils/deleteDialogCopy.ts` 里并有单测：它是用户做决定的唯一依据，
 * 不能只是模板里几个三元表达式。见该文件的注释——老文案对导入库说了假话。
 */
const deleteCopy = computed(() =>
  deleteDialogCopy(props.lib.imported, props.lib.icloud, {
    removePhotos: removePhotos.value,
    armed: photoConfirmArmed.value,
    deleting: props.deleting,
  }),
)

function confirmDelete(): void {
  if (props.deleting) return
  // 勾选了「同时删除照片副本」→ 第一次点击只是二次确认（防一次误点递归删掉整库原片）
  if (removePhotos.value && !photoConfirmArmed.value) {
    photoConfirmArmed.value = true
    return
  }
  emit('confirm', removePhotos.value)
}
</script>

<template>
  <ModalShell :z="Z.nested" name="delete-library" @close="emit('close')">
    <section class="delete-dialog" role="dialog" aria-modal="true" aria-labelledby="delete-dialog-title">
      <h3 id="delete-dialog-title">删除照片库「{{ lib.name }}」</h3>
      <p class="delete-warn">以下内容将被删除：</p>
      <ul class="delete-list">
        <li>照片库注册记录（从列表 / 切换 / 设置中移除）</li>
        <li>本地缓存目录（缩略图 / 数据库 / cookies 会话）</li>
      </ul>
      <label class="delete-check">
        <input v-model="removePhotos" type="checkbox" @change="photoConfirmArmed = false" />
        <span
          >同时删除照片根目录（<code>{{ lib.libraryRoot ?? '—' }}</code
          >，含你手动放入该目录的任何文件）</span
        >
      </label>

      <!-- 勾选后必须说清两类来源的不同后果。这是本弹窗存在的核心理由：
           导入的照片云端没有原件，是本机独有的一份。 -->
      <div v-if="removePhotos" class="delete-source-split">
        <!-- 有导入资产：红色警告，点明云端没有原件 -->
        <p
          v-if="deleteCopy.importWarning"
          class="delete-danger"
          :class="{ armed: photoConfirmArmed }"
          role="alert"
        >
          <b>{{ deleteCopy.importWarning }}</b>
        </p>
        <!-- 纯 iCloud 库 / iCloud 那一部分的说明（中性色，不是「安全绿灯」） -->
        <p v-if="deleteCopy.allSyncedNote" class="delete-safe-note">{{ deleteCopy.allSyncedNote }}</p>
        <p v-if="deleteCopy.icloudNote" class="delete-safe-note">{{ deleteCopy.icloudNote }}</p>
      </div>

      <!-- R-21：勾选后必须说清后果，并且要再点一次按钮才真正删（默认不勾选）。
           文案随二次确认状态切换，两段共用一个提示框（不在弹窗里堆两条红字） -->
      <p v-if="removePhotos" class="delete-danger" :class="{ armed: photoConfirmArmed }" role="alert">
        <template v-if="photoConfirmArmed">
          <b>已进入确认状态</b>：再点一次下方按钮，上述目录内的全部文件
          （含你手动放入的）将被永久删除，且<b>不进回收站、无法恢复</b>。
        </template>
        <template v-else>
          勾选后上述目录内的<b>全部文件（含你手动放入的）会被永久删除且不进回收站</b>，无法恢复。
        </template>
      </p>
      <ErrorBox v-if="error" :text="error" />
      <footer class="delete-actions">
        <button class="ui-btn" type="button" @click="emit('close')">取消</button>
        <button
          class="ui-btn ui-btn-danger onboard-btn"
          :class="{ 'armed-wait': removePhotos && !photoConfirmArmed, armed: photoConfirmArmed }"
          type="button"
          :disabled="deleting"
          @click="confirmDelete"
        >
          <svg v-if="photoConfirmArmed" class="armed-ico" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M8 2.2 14.4 13.4H1.6L8 2.2Z" />
            <path d="M8 6.2v3.4M8 11.6v.1" />
          </svg>
          {{ deleteCopy.buttonLabel }}
        </button>
      </footer>
    </section>
  </ModalShell>
</template>

<style scoped>
/* 删除确认弹窗 */
.delete-dialog {
  width: min(420px, 100%);
  padding: 20px 20px 16px;
  border: 1px solid var(--border-card);
  border-radius: 14px;
  background: var(--bg-panel);
  color: var(--text-1);
  box-shadow: 0 20px 60px rgb(0 0 0 / 22%);
}
.delete-dialog h3 {
  margin: 0 0 10px;
  font-size: 14px;
  font-weight: 700;
}
.delete-warn {
  margin: 0 0 8px;
  color: var(--text-2);
  font-size: 12px;
  line-height: 1.6;
}
.delete-list {
  margin: 0 0 12px;
  padding-left: 18px;
  color: var(--text-2);
  font-size: 12px;
  line-height: 1.8;
}
.delete-check {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 10px 12px;
  border: 1px solid var(--border-card);
  border-radius: 9px;
  background: var(--surface-soft);
  font-size: 12px;
  color: var(--text-1);
  line-height: 1.55;
  cursor: pointer;
}
.delete-check input {
  margin-top: 2px;
  accent-color: var(--accent);
}
.delete-check:has(input:focus-visible) {
  outline: 2px solid var(--accent-strong);
  outline-offset: 2px;
}
.delete-check code {
  font-family: ui-monospace, Consolas, monospace;
  font-size: 11px;
  word-break: break-all;
}
/* 勾选「删除照片副本」后的后果说明（R-21：二次确认前置提示） */
.delete-danger {
  margin: 8px 0 0;
  padding: 8px 10px;
  border: 1px solid color-mix(in srgb, var(--danger) 28%, transparent);
  border-radius: 8px;
  background: color-mix(in srgb, var(--danger) 8%, transparent);
  color: var(--danger);
  font-size: 11px;
  line-height: 1.6;
}
/* 进入二次确认：框线由淡红转实红、底色加深，与按钮的实心红一起表达「已经进入下一步」 */
.delete-danger.armed {
  border-color: var(--danger);
  background: color-mix(in srgb, var(--danger) 16%, transparent);
}
/*
 * 按来源分述的容器（S4）：上面一条讲「导入的照片会永久丢失」，下面一条讲
 * 「iCloud 的副本云端还有」。两块之间给一点间距，让它们读起来是两件事，
 * 而不是同一段警告的两句话。
 */
.delete-source-split {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: 8px;
}
/*
 * 「这一类删了也没关系」的说明。刻意用中性色而不是绿色——
 * 绿色会读成「安全，可以放心删」，而它真正的意思是「这部分有云端备份」。
 */
.delete-safe-note {
  margin: 0;
  padding: 8px 10px;
  border: 1px solid var(--border-soft);
  border-radius: 8px;
  background: var(--surface-soft);
  color: var(--text-2);
  font-size: 11px;
  line-height: 1.6;
}
.delete-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 16px;
}
/* 预备态（勾选删副本后的第一次点击前）：沿用 .ui-btn-danger 的淡红描边，
   hover 时用 8% 红底提示可点 */
.onboard-btn.armed-wait:hover:not(:disabled) {
  background: color-mix(in srgb, var(--danger) 8%, transparent);
}
/* 最终确认态：只把底色加深 + 弹跳一次。
   不再加 box-shadow 外光环——那圈半透明红外扩会和按钮自身的 1px 边框叠成「双层框」，很显脏 */
.ui-btn.ui-btn-danger.onboard-btn.armed {
  border-color: var(--danger);
  background: var(--danger);
  color: var(--bg-panel);
  animation: armed-pop 0.32s ease-out;
}
.ui-btn.ui-btn-danger.onboard-btn.armed:hover:not(:disabled) {
  border-color: color-mix(in srgb, var(--danger) 86%, var(--text-1));
  background: color-mix(in srgb, var(--danger) 86%, var(--text-1));
  color: var(--bg-panel);
}
@keyframes armed-pop {
  0% {
    transform: scale(0.96);
  }
  55% {
    transform: scale(1.03);
  }
  100% {
    transform: scale(1);
  }
}
.armed-ico {
  flex-shrink: 0;
}
.onboard-btn:disabled {
  opacity: 0.55;
  cursor: wait;
}
@media (prefers-reduced-motion: reduce) {
  .ui-btn.ui-btn-danger.onboard-btn.armed {
    animation: none;
  }
}
@media (max-width: 640px) {
  .delete-actions {
    flex-wrap: wrap;
  }
}
</style>
