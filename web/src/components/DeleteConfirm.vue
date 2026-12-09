<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'

/**
 * DeleteConfirm —— 删除确认弹框（照片墙 / 详情页共用）
 *
 * 两种形态：
 *   · 纯本地删除（cloudCount = 0）：保持原来的样子，一句话 + 两个按钮。
 *   · 含云端原片（cloudCount > 0）：展开成「本机 N 项 / 云端 M 项」两行数字，
 *     并强制勾选「我知道这会从 iCloud 云端删除原片」才允许点确认。
 *
 * 为什么云端那半要单独勾一下：本地删错了可以从备份或云端找回，
 * 云端删了就只能去 iCloud「最近删除」捞（30 天内，且期间仍占用配额）。
 * 两者代价不对等，不能共用一个「删除」按钮就让用户顺手点掉。
 *
 * 为什么文案不说「永久删除、立即释放空间」：
 *   云端删除是进「最近删除」，30 天内可恢复、期间仍占配额。说「永久」不准确，
 *   说「释放空间」更是骗人——想释放得用户自己去 iCloud 清空最近删除。
 */
const props = withDefaults(
  defineProps<{
    count: number
    deleting?: boolean
    /** 选中项里位于云端目录（icloud/）的数量；>0 才出现云端确认 */
    cloudCount?: number
    /** 合计体积（字节），可选；给了就在对应行后面显示 */
    totalBytes?: number
    cloudBytes?: number
  }>(),
  { deleting: false, cloudCount: 0 },
)

const emit = defineEmits<{ confirm: [deleteCloud: boolean]; cancel: [] }>()

/**
 * 云端删除的二次确认勾选。
 *
 * 刻意不做持久化：调用方都用 `v-if` 挂载本组件，每次打开都是新实例，`ref` 天然是 false。
 * 早先写过 `watch(count)` 来重置，但它漏掉了「连续两次删除项数相同」的情况
 * （count 没变化就不会触发），反而不如依赖挂载可靠。
 */
const ackCloud = ref(false)

const withCloud = computed(() => (props.cloudCount ?? 0) > 0)
const canConfirm = computed(() => !props.deleting && (!withCloud.value || ackCloud.value))

function fmt(bytes?: number): string {
  if (!bytes || bytes <= 0) return ''
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let v = bytes
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  return `${v >= 100 ? Math.round(v) : v.toFixed(1)} ${units[i]}`
}

/** P2-15：Esc 关闭弹窗。用 capture 阶段拦截，阻止 GridScroller 的 window keydown
 *  （bubble 阶段）也收到这个 Esc 去 clearSelection —— 否则选中被清空、count 变 0，
 *  弹窗变成「删除 0 个项目」。 */
function onKeydown(e: KeyboardEvent): void {
  if (e.key !== 'Escape') return
  e.stopPropagation()
  emit('cancel')
}
onMounted(() => window.addEventListener('keydown', onKeydown, true))
onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown, true))
</script>

<template>
  <div class="confirm-mask" @click.self="emit('cancel')">
    <div class="confirm-card" role="alertdialog" aria-modal="true">
      <div class="trash-icon">
        <svg width="26" height="26" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M3 6h18M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2m3 0v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>
          <path d="M10 11v6M14 11v6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>
        </svg>
      </div>

      <h3 class="title">确定删除选中的 {{ count }} 个项目？</h3>

      <template v-if="withCloud">
        <p class="desc">
          将从本机删除 {{ count }} 项；其中 {{ cloudCount }} 项会同时从 iCloud 云端删除。
        </p>
        <ul class="tally">
          <li>
            <span class="k">本机文件</span>
            <span class="v">{{ count }} 项<template v-if="fmt(totalBytes)"> · {{ fmt(totalBytes) }}</template></span>
          </li>
          <li class="danger">
            <span class="k">iCloud 云端原片</span>
            <span class="v">{{ cloudCount }} 项<template v-if="fmt(cloudBytes)"> · {{ fmt(cloudBytes) }}</template></span>
          </li>
        </ul>
        <p class="note">
          iCloud 那份会进入「最近删除」，30 天内可以找回；这段时间里它仍占用云端配额，
          想立刻释放需要你自己去 iCloud 清空最近删除。
        </p>
        <label class="ack">
          <input v-model="ackCloud" type="checkbox" :disabled="deleting" />
          <span>我知道这会从 iCloud 云端删除原片</span>
        </label>
      </template>
      <p v-else class="desc">这些项目将从本地照片库中永久删除，且无法恢复。</p>

      <div class="actions">
        <button type="button" class="btn cancel" @click="emit('cancel')">取消</button>
        <button type="button" class="btn danger" :disabled="!canConfirm" @click="emit('confirm', withCloud)">
          {{ deleting ? '删除中…' : '删除' }}
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.confirm-mask {
  position: fixed;
  inset: 0;
  z-index: 100;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.45);
}
.confirm-card {
  width: 340px;
  padding: 24px;
  border-radius: 14px;
  background: var(--bg-float);
  color: var(--text-1);
  box-shadow: 0 16px 48px rgba(0, 0, 0, 0.25);
  text-align: center;
}
.trash-icon {
  width: 52px;
  height: 52px;
  margin: 0 auto 14px;
  border-radius: 50%;
  background: rgba(10, 132, 255, 0.12);
  color: #0a84ff;
  display: flex;
  align-items: center;
  justify-content: center;
}
.title { font-size: 16px; font-weight: 600; margin: 0 0 8px; }
.desc { font-size: 13px; color: var(--text-2); margin: 0 0 16px; line-height: 1.5; }
/* 两行数字：让用户一眼看出「哪些是真删云端」，而不是只给一个总数 */
.tally {
  margin: 0 0 12px;
  padding: 10px 12px;
  list-style: none;
  border-radius: 9px;
  background: var(--bg-field);
  text-align: left;
}
.tally li {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  font-size: 12.5px;
  line-height: 1.7;
}
.tally .k { color: var(--text-3); }
.tally .v { color: var(--text-1); font-weight: 500; }
.tally li.danger .k { color: #c0453f; }
.tally li.danger .v { color: #c0453f; }
.note {
  margin: 0 0 14px;
  padding: 0 2px;
  font-size: 11px;
  line-height: 1.6;
  color: var(--text-3);
  text-align: left;
}
.ack {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  margin: 0 0 18px;
  padding: 9px 11px;
  border-radius: 9px;
  border: 1px solid var(--border);
  background: rgba(217, 83, 79, 0.06);
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-1);
  text-align: left;
  cursor: pointer;
}
.ack input { margin: 1px 0 0; flex: 0 0 auto; cursor: pointer; }
.actions { display: flex; gap: 12px; }
.btn {
  flex: 1;
  height: 36px;
  border: none;
  border-radius: 9px;
  font-size: 14px;
  font-weight: 500;
  cursor: pointer;
  font-family: inherit;
}
.btn.cancel { background: var(--bg-field); color: var(--text-1); }
.btn.cancel:hover { background: var(--bg-field-hover); }
.btn.danger { background: #ff3b30; color: #fff; }
.btn.danger:disabled { opacity: 0.45; cursor: not-allowed; }
</style>
