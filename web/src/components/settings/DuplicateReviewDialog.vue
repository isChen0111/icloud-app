<script setup lang="ts">
/**
 * 疑似重复 · 逐项确认（3.5-15，设计见《4.6 补绑 iCloud：难点在「重复」》）
 *
 * 为什么需要这个窗口：纯本地库里的照片在 `import/`，补绑 iCloud 之后同一张又会被
 * 同步到 `icloud/`。`assets` 的唯一键是 `file_path`，路径不同就是两条记录，
 * 照片墙于是把同一张照片显示两遍。
 *
 * 三种动作，全部**不删文件**：
 *   - 保留 iCloud 版 → 把导入那份标 dup_of，它从照片墙/计数/搜索里消失（文件还在）
 *   - 保留导入版   → 反过来，隐藏云端那份（用户可能整理过导入目录的命名）
 *   - 不是重复     → 记为「已判断」，以后不再列出（照片保持原样）
 * 已经处理过的收在「已处理」页，可逐条撤销 —— 误点一下不该是单向门。
 *
 * 判据可信度不写进按钮，只写在提示里：实况照片靠 UUID，其余靠「文件名 + 拍摄时间」，
 * 后者是近似，所以每个动作都要人点一下。自动处理在这件事上没有正确率可言。
 */
import { computed, onMounted, ref } from 'vue'
import {
  fetchDuplicates,
  ignoreDuplicate,
  markDuplicate,
  thumbUrl,
  unignoreDuplicate,
  unmarkDuplicate,
} from '../../api/client'
import type { DuplicateCounts, DuplicatePair, DuplicateReview } from '../../types'
import { formatBytes } from '../../utils/format'
import { useAssetStore } from '../../stores/assets'
import { useTaskStore } from '../../stores/tasks'
import ModalShell from '../base/ModalShell.vue'
import ErrorBox from '../base/ErrorBox.vue'
import { Z } from '../../utils/layers'

const emit = defineEmits<{
  close: []
  /** 计数变化：设置页卡片上的「疑似重复 N 项」要跟着变 */
  changed: [counts: DuplicateCounts]
}>()

const assetStore = useAssetStore()
const tasks = useTaskStore()

const data = ref<DuplicateReview | null>(null)
const tab = ref<'pending' | 'handled'>('pending')
const loading = ref(false)
const loaded = ref(false)
const error = ref('')
/** 正在处理的那条（按钮各自转圈，而不是整窗禁用） */
const busyId = ref<number | null>(null)

const pending = computed(() => data.value?.items ?? [])
const resolved = computed(() => data.value?.resolved ?? [])
const ignored = computed(() => data.value?.ignored ?? [])
const handledCount = computed(() => resolved.value.length + ignored.value.length)

function day(value: string): string {
  // date_taken 是「本地时间 + 偏移」的 ISO 串，取前 10 位即可，不经过 Date 以免时区抖动
  return value.slice(0, 10)
}

async function load(): Promise<void> {
  if (!loaded.value) loading.value = true
  error.value = ''
  try {
    data.value = await fetchDuplicates()
    loaded.value = true
  } catch (err) {
    error.value = err instanceof Error ? err.message : '读取重复项失败'
  } finally {
    loading.value = false
  }
}

/**
 * 跑一个动作：成功后重新拉列表并让照片墙与顶栏计数跟上。
 *
 * 为什么在这里刷新照片墙而不是往上层抛事件：标记会立刻改变墙上的内容，
 * 等的这 15 秒空闲轮询里用户会以为「点了没反应」。`assetStore.refresh()` 保留
 * 当前滚动位置（见 stores/assets.ts），不会把人弹回顶部。
 */
async function run(dupId: number, action: () => Promise<DuplicateCounts>): Promise<void> {
  if (busyId.value !== null) return
  busyId.value = dupId
  error.value = ''
  try {
    const counts = await action()
    emit('changed', counts)
    await load()
    void assetStore.refresh().catch(() => {})
    void tasks.refresh({ force: true })
  } catch (err) {
    error.value = err instanceof Error ? err.message : '操作失败'
  } finally {
    busyId.value = null
  }
}

const keepCloud = (pair: DuplicatePair) => run(pair.dupId, () => markDuplicate(pair.dupId, pair.keepId))
const keepImported = (pair: DuplicatePair) => run(pair.dupId, () => markDuplicate(pair.keepId, pair.dupId))
const ignorePair = (pair: DuplicatePair) => run(pair.dupId, () => ignoreDuplicate(pair.dupId))
const undo = (pair: DuplicatePair) => run(pair.dupId, () => unmarkDuplicate(pair.dupId))
const recheck = (pair: DuplicatePair) => run(pair.dupId, () => unignoreDuplicate(pair.dupId))

function pathHint(p: string): string {
  // 两种情况都可能：保留云端那份时，导入那份是 dup；反过来保留导入那份时，dup 是云端那份
  return p.startsWith('import/') || p.startsWith('import\\') ? '导入目录 import/' : '云端目录 icloud/'
}

function matchHint(match: DuplicatePair['match']): string {
  if (match === 'cid') return '实况 UUID 相同'
  if (match === 'filename-date') return '文件名与拍摄时间相同'
  return '已手工确认'
}

onMounted(load)
</script>

<template>
  <ModalShell :z="Z.modal" name="duplicate-review" @close="emit('close')">
    <section class="dup-dialog" role="dialog" aria-modal="true" aria-labelledby="dup-title">
      <header class="dup-head">
        <div>
          <h2 id="dup-title">疑似重复</h2>
          <p>补绑 iCloud 后，导入过的照片会与云端那份各存一份。这里逐项确认，<b>不会删除任何文件</b>。</p>
        </div>
        <button class="dup-close" type="button" aria-label="关闭" @click="emit('close')">×</button>
      </header>

      <div class="dup-tabs" role="tablist" aria-label="重复项分组">
        <button
          type="button"
          role="tab"
          :aria-selected="tab === 'pending'"
          :class="{ on: tab === 'pending' }"
          @click="tab = 'pending'"
        >
          待确认 {{ pending.length }}
        </button>
        <button
          type="button"
          role="tab"
          :aria-selected="tab === 'handled'"
          :class="{ on: tab === 'handled' }"
          @click="tab = 'handled'"
        >
          已处理 {{ handledCount }}
        </button>
      </div>

      <ErrorBox :text="error" boxed @dismiss="error = ''" />

      <div class="dup-body">
        <p v-if="loading" class="dup-hint">正在比对…</p>

        <template v-else-if="tab === 'pending'">
          <p v-if="pending.length === 0" class="dup-empty">
            没有待确认的重复项。补绑 iCloud 并同步之后，这里会列出「导入目录里已经有一份」的照片。
          </p>
          <article v-for="pair in pending" :key="pair.dupId" class="dup-item">
            <div class="dup-pair">
              <figure class="dup-side">
                <img :src="thumbUrl(pair.keepId, 'grid', 0)" alt="" loading="lazy" />
                <figcaption>
                  <span class="dup-side-tag">{{ pathHint(pair.keepPath) }}</span>
                  <code>{{ pair.keepPath }}</code>
                </figcaption>
              </figure>
              <figure class="dup-side">
                <img :src="thumbUrl(pair.dupId, 'grid', 0)" alt="" loading="lazy" />
                <figcaption>
                  <span class="dup-side-tag">{{ pathHint(pair.dupPath) }}</span>
                  <code>{{ pair.dupPath }}</code>
                </figcaption>
              </figure>
            </div>
            <div class="dup-meta">
              <span class="dup-name">{{ pair.filename }}</span>
              <span>{{ day(pair.dateTaken) }}</span>
              <span v-if="pair.keepSize !== null || pair.dupSize !== null">
                {{ formatBytes(pair.keepSize ?? 0) }} / {{ formatBytes(pair.dupSize ?? 0) }}
              </span>
              <span class="dup-match">{{ matchHint(pair.match) }}</span>
            </div>
            <div class="dup-actions">
              <button
                class="btn-primary"
                type="button"
                :disabled="busyId !== null"
                @click="keepCloud(pair)"
              >
                保留云端版，隐藏导入版
              </button>
              <button
                class="btn-ghost"
                type="button"
                :disabled="busyId !== null"
                @click="keepImported(pair)"
              >
                保留导入版，隐藏云端版
              </button>
              <button class="btn-ghost quiet" type="button" :disabled="busyId !== null" @click="ignorePair(pair)">
                不是同一张
              </button>
            </div>
          </article>
        </template>

        <template v-else>
          <p v-if="handledCount === 0" class="dup-empty">还没有处理过的重复项。</p>

          <h3 v-if="resolved.length" class="dup-sub">已隐藏 {{ resolved.length }} 项</h3>
          <article v-for="pair in resolved" :key="`r${pair.dupId}`" class="dup-item handled">
            <div class="dup-pair small">
              <img :src="thumbUrl(pair.keepId, 'grid', 0)" alt="" loading="lazy" />
              <img :src="thumbUrl(pair.dupId, 'grid', 0)" alt="" loading="lazy" class="dim" />
            </div>
            <div class="dup-meta">
              <span class="dup-name">{{ pair.filename }}</span>
              <span>{{ day(pair.dateTaken) }}</span>
              <span class="dup-match">保留 {{ pathHint(pair.keepPath) }}</span>
            </div>
            <div class="dup-actions">
              <button class="btn-ghost" type="button" :disabled="busyId !== null" @click="undo(pair)">
                撤销（重新显示两份）
              </button>
            </div>
          </article>

          <h3 v-if="ignored.length" class="dup-sub">已判断不是重复 {{ ignored.length }} 项</h3>
          <article v-for="pair in ignored" :key="`i${pair.dupId}`" class="dup-item handled">
            <div class="dup-pair small">
              <img :src="thumbUrl(pair.keepId, 'grid', 0)" alt="" loading="lazy" />
              <img :src="thumbUrl(pair.dupId, 'grid', 0)" alt="" loading="lazy" />
            </div>
            <div class="dup-meta">
              <span class="dup-name">{{ pair.filename }}</span>
              <span>{{ day(pair.dateTaken) }}</span>
            </div>
            <div class="dup-actions">
              <button class="btn-ghost" type="button" :disabled="busyId !== null" @click="recheck(pair)">
                重新检查
              </button>
            </div>
          </article>
        </template>
      </div>

      <footer class="dup-foot">
        <span>隐藏只影响照片墙与计数，文件仍在库里，随时可撤销。</span>
        <button class="btn-ghost" type="button" @click="emit('close')">关闭</button>
      </footer>
    </section>
  </ModalShell>
</template>

<style scoped>
.dup-dialog {
  display: flex;
  flex-direction: column;
  width: min(720px, 100%);
  max-height: min(760px, 90vh);
  overflow: hidden;
  background: var(--bg-panel);
  border-radius: 14px;
  box-shadow: var(--shadow);
}
.dup-head {
  display: flex;
  gap: 16px;
  align-items: flex-start;
  justify-content: space-between;
  padding: 18px 20px 10px;
}
.dup-head h2 {
  margin: 0 0 4px;
  font-size: 15px;
}
.dup-head p {
  margin: 0;
  max-width: 56ch;
  color: var(--text-2);
  font-size: 12px;
  line-height: 1.6;
}
.dup-head b {
  color: var(--text-1);
  font-weight: 600;
}
.dup-close {
  flex: none;
  width: 26px;
  height: 26px;
  color: var(--text-2);
  font-size: 18px;
  line-height: 1;
  background: none;
  border: 0;
  border-radius: 7px;
  cursor: pointer;
}
.dup-close:hover {
  color: var(--text-1);
  background: var(--bg-hover);
}
.dup-tabs {
  display: flex;
  gap: 6px;
  padding: 0 20px 10px;
  border-bottom: 1px solid var(--border);
}
.dup-tabs button {
  padding: 5px 10px;
  color: var(--text-2);
  font-size: 12px;
  background: var(--bg-field);
  border: 0;
  border-radius: 7px;
  cursor: pointer;
}
.dup-tabs button.on {
  color: var(--accent);
  background: var(--bg-active);
}
.dup-body {
  flex: 1;
  min-height: 120px;
  padding: 12px 20px;
  overflow: auto;
}
.dup-hint,
.dup-empty {
  margin: 8px 0;
  color: var(--text-3);
  font-size: 12px;
  line-height: 1.7;
}
.dup-item {
  padding: 12px 0;
  border-bottom: 1px solid var(--border);
}
.dup-item:last-child {
  border-bottom: 0;
}
.dup-pair {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;
}
.dup-pair.small {
  max-width: 260px;
}
.dup-pair.small img {
  height: 64px;
}
.dup-pair img {
  width: 100%;
  height: 150px;
  object-fit: cover;
  background: var(--bg-meta);
  border-radius: 8px;
}
.dup-pair img.dim {
  opacity: 0.55;
}
.dup-side {
  margin: 0;
}
.dup-side figcaption {
  display: flex;
  gap: 6px;
  align-items: baseline;
  margin-top: 6px;
  color: var(--text-3);
  font-size: 11px;
  overflow: hidden;
}
.dup-side code {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dup-side-tag {
  flex: none;
  color: var(--text-2);
}
.dup-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  margin-top: 8px;
  color: var(--text-3);
  font-size: 11px;
}
.dup-name {
  color: var(--text-1);
  font-size: 12px;
  font-weight: 600;
}
.dup-match {
  color: var(--accent);
}
.dup-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 10px;
}
.dup-sub {
  margin: 14px 0 4px;
  color: var(--text-2);
  font-size: 11px;
  font-weight: 600;
}
.btn-primary,
.btn-ghost {
  padding: 5px 10px;
  font-size: 11.5px;
  border: 0;
  border-radius: 7px;
  cursor: pointer;
}
.btn-primary {
  color: #fff;
  background: var(--accent);
}
.btn-ghost {
  color: var(--text-1);
  background: var(--bg-field);
}
.btn-ghost.quiet {
  color: var(--text-2);
  background: none;
}
button:disabled {
  opacity: 0.5;
  cursor: default;
}
.dup-foot {
  display: flex;
  gap: 12px;
  align-items: center;
  justify-content: space-between;
  padding: 10px 20px;
  color: var(--text-3);
  font-size: 11px;
  border-top: 1px solid var(--border);
}
@media (max-width: 560px) {
  .dup-pair {
    grid-template-columns: 1fr;
  }
  .dup-pair img {
    height: 120px;
  }
}
</style>
