<script setup lang="ts">
/**
 * 预览图失败清单（顶栏「资源状态」浮层 → 「失败 N 项 >」打开）。
 *
 * 从 App.vue 抽出来：10 个状态 ref + 3 个动作函数 + 一个弹窗，与 App 的其余部分
 * （路由、库切换、导入进度、扫描四态）没有任何交集，放在一起只是让 App 更难读。
 *
 * 组件自己管加载与刷新；对外的口子只有两个：
 *   - close：用户关窗口
 *   - changed：重试 / 忽略成功后，让父级重拉一次 stats（顶栏「预览图失败 · N 项」要跟着变）
 *
 * 为什么打开就拉、不做缓存：这份清单变动很慢（失败要攒），但只要用户打开就一定是
 * 想处理它，而一次请求只有几 KB。缓存反而会让「刚重试完又打开」看到旧的失败项。
 */
import { computed, onMounted, ref } from 'vue'
import { fetchThumbnailFailures, retryThumbnailFailures, setThumbnailFailuresIgnored } from '../api/client'
import type { ThumbnailFailure } from '../types'
import ModalShell from './base/ModalShell.vue'
import ErrorBox from './base/ErrorBox.vue'
import { Z } from '../utils/layers'

const emit = defineEmits<{ close: []; changed: [] }>()

const items = ref<ThumbnailFailure[]>([])
const activeCount = ref(0)
const ignoredCount = ref(0)
const filter = ref<'active' | 'ignored'>('active')
const loading = ref(false)
const loaded = ref(false)
const actionRunning = ref(false)
const error = ref('')
const numberFormat = new Intl.NumberFormat('zh-CN')

const visibleItems = computed(() =>
  items.value.filter((item) => (filter.value === 'ignored' ? item.ignored === 1 : item.ignored === 0)),
)

async function load(): Promise<void> {
  // 首次加载才显示「正在读取」：动作后的重拉若也切 loading，列表会闪一下白
  if (!loaded.value) loading.value = true
  error.value = ''
  try {
    const result = await fetchThumbnailFailures()
    items.value = result.items
    activeCount.value = result.activeCount
    ignoredCount.value = result.ignoredCount
    loaded.value = true
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err)
  } finally {
    loading.value = false
  }
}

async function retry(ids?: number[]): Promise<void> {
  actionRunning.value = true
  error.value = ''
  try {
    await retryThumbnailFailures(ids ? { ids } : { all: true })
    await load()
    emit('changed')
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err)
  } finally {
    actionRunning.value = false
  }
}

async function setIgnored(ids: number[], ignored: boolean): Promise<void> {
  actionRunning.value = true
  error.value = ''
  try {
    await setThumbnailFailuresIgnored({ ids }, ignored)
    await load()
    emit('changed')
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err)
  } finally {
    actionRunning.value = false
  }
}

onMounted(load)
</script>

<template>
  <ModalShell :z="Z.modal" name="thumb-failures" @close="emit('close')">
    <section class="failure-dialog" role="dialog" aria-modal="true" aria-labelledby="failure-dialog-title">
      <header class="failure-dialog-header">
        <div>
          <h2 id="failure-dialog-title">预览图失败</h2>
          <p>这只影响照片墙预览，不会删除或修改原始照片、视频。</p>
        </div>
        <button class="dialog-close" type="button" aria-label="关闭" @click="emit('close')">×</button>
      </header>
      <div class="failure-toolbar">
        <div class="failure-tabs" role="tablist" aria-label="失败项目筛选">
          <button
            type="button"
            role="tab"
            :aria-selected="filter === 'active'"
            :class="{ selected: filter === 'active' }"
            @click="filter = 'active'"
          >
            失败 {{ numberFormat.format(activeCount) }}
          </button>
          <button
            type="button"
            role="tab"
            :aria-selected="filter === 'ignored'"
            :class="{ selected: filter === 'ignored' }"
            @click="filter = 'ignored'"
          >
            已忽略 {{ numberFormat.format(ignoredCount) }}
          </button>
        </div>
        <button
          v-if="filter === 'active' && activeCount > 0"
          class="action-button primary"
          type="button"
          :disabled="actionRunning"
          @click="retry()"
        >
          全部重试
        </button>
      </div>
      <ErrorBox v-if="error" :text="error" boxed />
      <div class="failure-list" aria-live="polite">
        <p v-if="loading" class="failure-empty">正在读取失败项目…</p>
        <p v-else-if="visibleItems.length === 0" class="failure-empty">
          {{ filter === 'active' ? '没有失败项目。' : '没有已忽略的项目。' }}
        </p>
        <article v-for="item in visibleItems" v-else :key="item.id" class="failure-item">
          <div class="failure-item-copy">
            <strong>{{ item.filename }}</strong>
            <code>{{ item.filePath }}</code>
            <span class="failure-reason">
              {{ item.error || '失败时未记录详细原因；可以尝试重新生成预览图。' }}
            </span>
          </div>
          <div class="failure-item-actions">
            <template v-if="item.ignored === 0">
              <button
                class="action-button primary"
                type="button"
                :disabled="actionRunning"
                @click="retry([item.id])"
              >
                重试
              </button>
              <button
                class="action-button"
                type="button"
                :disabled="actionRunning"
                @click="setIgnored([item.id], true)"
              >
                忽略提醒
              </button>
            </template>
            <button
              v-else
              class="action-button"
              type="button"
              :disabled="actionRunning"
              @click="setIgnored([item.id], false)"
            >
              恢复提醒
            </button>
          </div>
        </article>
      </div>
      <footer class="failure-dialog-footer">
        忽略只会从失败提醒中移除该项目，不会删除文件；仍可在“已忽略”中恢复提醒。
      </footer>
    </section>
  </ModalShell>
</template>

<style scoped>
/* 样式逐条照搬 App.vue 原样（只改了 ErrorBox 的边距），避免「抽出去顺便美化」
   把用户看惯的失败清单换了个样子。 */
.failure-dialog {
  display: flex;
  flex-direction: column;
  width: min(660px, 100%);
  max-height: min(720px, 90vh);
  overflow: hidden;
  border: 1px solid var(--border);
  border-radius: 14px;
  background: var(--bg-panel);
  color: var(--text-1);
  box-shadow: 0 18px 54px rgb(0 0 0 / 28%);
}
.failure-dialog-header,
.failure-toolbar,
.failure-dialog-footer {
  flex: 0 0 auto;
}
.failure-dialog-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  padding: 19px 20px 14px;
}
.failure-dialog-header h2 {
  margin: 0 0 4px;
  font-size: 16px;
}
.failure-dialog-header p,
.failure-dialog-footer {
  color: var(--text-2);
  font-size: 11px;
  line-height: 1.5;
}
.dialog-close {
  width: 30px;
  height: 30px;
  border: 0;
  border-radius: 7px;
  background: var(--bg-field);
  color: var(--text-2);
  font-size: 21px;
  line-height: 1;
  cursor: pointer;
}
.failure-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 0 20px 12px;
  border-bottom: 1px solid var(--border);
}
.failure-tabs {
  display: flex;
  gap: 6px;
}
.failure-tabs button {
  padding: 6px 9px;
  border: 1px solid transparent;
  border-radius: 7px;
  background: transparent;
  color: var(--text-2);
  font: inherit;
  font-size: 11px;
  cursor: pointer;
}
.failure-tabs button.selected {
  border-color: var(--border);
  background: var(--bg-field);
  color: var(--text-1);
}
.action-button {
  padding: 6px 9px;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: var(--bg-panel);
  color: var(--text-1);
  font: inherit;
  font-size: 11px;
  white-space: nowrap;
  cursor: pointer;
}
.action-button.primary {
  border-color: #4384ee;
  background: #4384ee;
  color: #fff;
}
.action-button:disabled {
  opacity: 0.55;
  cursor: wait;
}
.failure-list {
  min-height: 100px;
  overflow: auto;
  overscroll-behavior: contain;
}
.failure-empty {
  padding: 28px 20px;
  color: var(--text-2);
  font-size: 12px;
  text-align: center;
}
.failure-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 12px 20px;
  border-bottom: 1px solid var(--border);
}
.failure-item-copy {
  display: grid;
  min-width: 0;
  gap: 4px;
}
.failure-item-copy strong {
  overflow: hidden;
  font-size: 12px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.failure-item-copy code,
.failure-reason {
  overflow-wrap: anywhere;
  color: var(--text-2);
  font-size: 10px;
  line-height: 1.45;
}
.failure-item-copy code {
  font-family: ui-monospace, Consolas, monospace;
}
.failure-item-actions {
  display: flex;
  flex: 0 0 auto;
  gap: 6px;
}
.failure-dialog-footer {
  padding: 11px 20px;
  border-top: 1px solid var(--border);
}
/* ErrorBox 是通用块，这里只补上原来 .failure-error 的左右边距与顶部间隔 */
:deep(.eb) {
  flex: 0 0 auto;
  margin: 10px 20px 0;
}
</style>
