<script setup lang="ts">
/**
 * 错误 / 提示条。
 *
 * 改造前有 8 份各自实现的错误文案：`auth-error`、`import-error`、`onboard-error`、
 * `delete-error`、`mv-error`、`cd-error`、`sv-error`、`failure-error`，
 * 颜色三种（`#d05245` / `#d9534f` / `var(--bad, #d05245)`）、字号两种（11 / 11.5），
 * 间距各不相同。用户看到的是「同样是报错，样式每处都不一样」。
 *
 * 只做两种形态，按用途而不是按位置选：
 *   - 默认（`boxed=false`）：贴在输入框或按钮下方的**校验/操作失败**文案，占位小、不抢焦点
 *   - `boxed`：需要用户停下来读的**后果说明**（删库失败、云端删除被拒），带底色与描边
 *
 * `tone` 只有三个值，刻意不给任意颜色：「重要」这个语义在 UI 里已经够用，
 * 再细分就会有人为「哪种红更红」讨论半天。
 */
withDefaults(
  defineProps<{
    /** 文案；空串时整块不渲染（避免调用方到处写 v-if） */
    text?: string
    /** danger=失败/阻止，warn=降级/需注意，info=中性说明 */
    tone?: 'danger' | 'warn' | 'info'
    /** 带底色描边的强调形态，用于需要细读的后果说明 */
    boxed?: boolean
  }>(),
  { text: '', tone: 'danger', boxed: false },
)

const emit = defineEmits<{ dismiss: [] }>()

defineSlots<{ default?: () => unknown }>()
</script>

<template>
  <p v-if="text || $slots.default" class="eb" :class="[tone, { boxed }]" role="alert">
    <span class="eb-text"
      ><slot>{{ text }}</slot></span
    >
  </p>
</template>

<style scoped>
.eb {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  margin: 0;
  font-size: 11.5px;
  line-height: 1.55;
  overflow-wrap: anywhere;
}
.eb-text {
  flex: 1;
  min-width: 0;
}

/* 默认形态：只有颜色，不占版面 */
.eb.danger {
  color: var(--danger);
}
.eb.warn {
  color: var(--warn);
}
.eb.info {
  color: var(--text-2);
}

/* 强调形态：给「读之前不该动手」的说明用 */
.eb.boxed {
  padding: 9px 11px;
  border: 1px solid color-mix(in srgb, var(--danger) 28%, transparent);
  border-radius: 9px;
  background: color-mix(in srgb, var(--danger) 8%, transparent);
}
.eb.boxed.warn {
  border-color: var(--warn-line);
  background: var(--warn-soft);
}
.eb.boxed.info {
  border-color: var(--border-card);
  background: var(--surface-soft);
}
</style>
