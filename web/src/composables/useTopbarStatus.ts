/**
 * 顶栏的全部「状态描述」派生（阶段 4-4b 第一步）
 *
 * 这些 computed 只做一件事：把 `/api/stats` 与任务 store 的原始字段翻译成
 * 「现在到底在干什么」的一句人话 + 一个色点。它们不碰 DOM、不发请求、没有副作用，
 * 唯一的输入是 `useTaskStore()`。
 *
 * 为什么单独抽出来：
 *   ① 它们原本散在 `App.vue` 的 script 里，与路由、库切换、认证、设置页的流程控制
 *      混在一起，改一句文案要在大文件里上下找半天；
 *   ② 这是全项目**最值得写单测**的一段——「扫描中 + 搬运中」该显示什么，
 *      「同步完成但有预览图失败」算哪种颜色，全是输入输出明确的判断，
 *      不需要挂载任何组件（阶段 5 的 vitest 首批直接测这里）。
 *
 * 一条贯穿始终的口径（ADR-0014 事件驱动增量登记后更新）：`stats.scan.status` 单独
 * 一个字段**不足以**描述「现在在干什么」。导入/同步分两段——① 搬运文件（期间持续
 * 做增量登记入库与缩略图准备，但没有完整扫描在跑）② 收尾全量对账扫描；而 scanProgress
 * 是模块级单例，会保留上一轮的 `status='done'` 与旧计数。所以这里到处出现
 * `landingBusy`（导入或同步在搬运/收尾）来把这层区分补回来。
 */
import { computed, watch } from 'vue'
import { useTaskStore } from '../stores/tasks'
import type { Stats } from '../types'
import { canSync, libAuthAction, libAuthState, type LibAuthState } from '../utils/libAuth'
import { useCountdown } from './usePolling'

/** 扫描行的四态（外加落库等待，见 scanPhase 的注释） */
export type ScanPhase = 'idle' | 'scanning' | 'waiting' | 'error' | 'done'

/**
 * 预览图行的五态。
 * 刻意**不挂在 ScanPhase 上**：两者不同源——缩略图队列在资产登记成功后即被唤醒，
 * 同步期间常见稳态是「上一轮扫完、队列在跑、下一轮还没开始」，
 * 把两行绑在一起会让「正在生成 11 项」的进度条上方写着「等待扫描完成」。
 */
export type ThumbPhase = 'scanning' | 'preparing' | 'failed' | 'ready' | 'empty'

/** 行图标配色：active 蓝 / warning 黄 / done 绿 / error 红 / neutral 中性 */
export type RowTone = 'active' | 'warning' | 'done' | 'error' | 'neutral'

export function useTopbarStatus() {
  const tasks = useTaskStore()
  const stats = computed(() => tasks.stats)
  const numberFormat = new Intl.NumberFormat('zh-CN')

  /* ---------------- 计数 ---------------- */

  /** 照片数：含实况照片（它们是「一张照片 + 一段视频」两个文件，计照片不计视频） */
  const photoCount = computed(() => (stats.value ? stats.value.photos + stats.value.livePhotos : 0))
  const videoCount = computed(() => stats.value?.videos ?? 0)

  /* ---------------- 搬运中（导入归置 / iCloud 下载） ---------------- */

  /**
   * 搬运中：导入归置（本地导入/上传）或 iCloud 下载/收尾。这一段没有完整扫描在跑，
   * 但文件会持续增量登记入库、缩略图队列也会被唤醒——顶栏与扫描行都要照实说
   * 「在忙什么」以及「结束前/结束后分别做什么」，不能再说要等落库完成才入库。
   */
  const landingBusy = computed(() => tasks.importBusy || tasks.syncBusy)

  const importState = computed(() => tasks.importState)

  /**
   * 导入百分比。null = 还不知道总数（归置前要先遍历源目录，大目录这一步就要几十秒），
   * 此时显示「准备中」而不是 0%——0% 会让人以为卡住了。
   */
  const importPercent = computed<number | null>(() => {
    const i = importState.value
    if (!i || i.totalFiles <= 0) return null
    return Math.min(100, Math.floor((i.processedFiles / i.totalFiles) * 100))
  })

  /** 收尾全量对账阶段（文件已归置完，增量登记已在归置期间持续完成）：不可取消，进度也不归它管 */
  const importScanning = computed(() => importState.value?.phase === 'scanning')
  /** 已请求取消、后端流水线还在收尾（文件可能正卡在一个大文件的拷贝中） */
  const importCancelling = computed(() => importState.value?.cancelRequested === true)

  /** 导入阶段文案（顶栏摘要与浮层标题同源，避免两处措辞打架） */
  const importPhaseText = computed(() => {
    const i = importState.value
    if (!i) return '正在导入新照片'
    // 收尾对账阶段只报「归置的结果」，过程交给扫描行——此前这里写「正在写入照片库 /
    // 正在建立索引」，与扫描行的「照片库扫描中 / 更新图库」是同一个 runScan 的两套措辞
    if (i.phase === 'scanning') return '照片已归置完成'
    if (i.cancelRequested) return '正在取消导入'
    if (importPercent.value === null) return '正在准备导入'
    return '正在导入新照片'
  })

  /** 顶栏摘要：收尾全量对账阶段没有百分比（全库遍历的进度在扫描行里） */
  const importSummary = computed(() => {
    const pct = importPercent.value
    if (importPhaseText.value !== '正在导入新照片' || pct === null) return importPhaseText.value
    return `正在导入新照片 · ${pct}%`
  })

  /** 浮层导入行的说明文字：总数、已处理、跳过、失败一目了然 */
  const importCountText = computed(() => {
    const i = importState.value
    if (!i) return ''
    // 收尾对账阶段只给结果（共归置多少），进度看扫描行，避免同一件事两处各说一遍
    if (i.phase === 'scanning') return `共 ${numberFormat.format(i.processedFiles)} 个文件`
    if (i.totalFiles <= 0) return '正在遍历源目录，统计待导入的文件'
    const parts = [`${numberFormat.format(i.processedFiles)} / ${numberFormat.format(i.totalFiles)}`]
    if (i.skipped > 0) parts.push(`跳过 ${numberFormat.format(i.skipped)}`)
    if (i.failedCount > 0) parts.push(`失败 ${numberFormat.format(i.failedCount)}`)
    return parts.join(' · ')
  })

  /** 可取消：收尾对账阶段后端会 409，已请求取消时按钮也该锁住（否则用户会反复点） */
  const importCanCancel = computed(() => tasks.importBusy && !importScanning.value && !importCancelling.value)

  /**
   * 搬运中的一句话——顶栏摘要与浮层大标题的**唯一来源**。
   *
   * 之前「正在下载新照片」在 statusSummary 与 headingTitle 里各硬编码一次，靠人工
   * 保持一致；导入那边又是第三套（importPhaseText / importSummary）。这里收成一处：
   * 带百分比的给紧凑的顶栏，不带百分比的给大标题（大标题下还有同步按钮与状态行，
   * 再塞百分比会挤）。
   */
  function landingSentence(withPercent: boolean): string {
    if (!tasks.importBusy) return '正在下载新照片'
    return withPercent ? importSummary.value : importPhaseText.value
  }

  /* ---------------- 顶栏摘要 ---------------- */

  /**
   * 当前长任务的库名后缀：` · 我的相册`。
   * 顶栏摘要原本只说「正在同步」，多库之后这句话缺主语——用户不知道该等哪个库，
   * 也不知道去哪个库取消。库名为空时返回空串，退回旧文案。
   */
  const taskLibSuffix = computed(() => {
    const name = stats.value?.task?.libraryName
    return name ? ` · ${name}` : ''
  })

  /**
   * 扫描 / 搬运任务的库名后缀。
   *
   * 这两类任务**一定作用在当前激活库上**（同步与导入的接口都按激活库校验，
   * 切库前必须先空闲），所以取 `stats.library.name` 而不是 `task.libraryName`：
   * 后者在「任务刚起、`activeJob()` 还没置位」的短暂窗口里是空的，
   * 那一瞬间顶栏会退化成「正在扫描 · 已检查 N 个文件」，恰好是多库下最需要主语的时候。
   */
  const currentLibSuffix = computed(() => {
    const name = stats.value?.library?.name
    return name ? ` · ${name}` : ''
  })

  const statusSummary = computed(() => {
    if (!stats.value) return tasks.online ? '资源状态暂不可用' : '正在连接照片库…'
    /**
     * 名下还没有库。必须在这里先说清：后端 `GET /api/stats` 在「没有库」时
     * 回的是零值快照且 `library: null`（S3 收尾补的读闸，见 `http/library-scope.ts`），
     * 若继续走下面的「扫描 idle」分支，顶栏会显示「等待照片库检查」——
     * 那读起来像「库在、只是还没扫」，而实际是这个账号一个库都没有。
     */
    if (stats.value.library === null) return '还没有照片库'

    const { scan, thumbnails } = stats.value
    if (scan.status === 'scanning') {
      // 遍历目录 + 筛媒体文件期间还不知道总数（totalFiles=0），此时显示阶段文案而不是
      // 「已检查 0 个文件」，避免把正常的收集期误读成卡死；拿到总数后再报 N / M。
      if (scan.totalFiles <= 0) return `正在扫描${currentLibSuffix.value} · 正在遍历目录…`
      return `正在扫描${currentLibSuffix.value} · 已检查 ${numberFormat.format(scan.scannedFiles)} / ${numberFormat.format(scan.totalFiles)} 个文件`
    }
    if (scan.status === 'error') return '照片库扫描失败'
    // 搬运中优先于「已同步」：文件正在落位、增量登记和缩略图队列都在跑，不能显示成静止的已完成状态。
    // 导入要说清进度（关掉导入弹窗后，这行是唯一的常驻可见位置）
    if (landingBusy.value) return `${landingSentence(true)}${currentLibSuffix.value}`
    // 对齐检查 / 迁移不落进上面两支（它们既不扫描也不搬运），但同样在占着库
    const task = stats.value.task
    if (task && task.kind !== 'scan') {
      const label =
        task.kind === 'sync'
          ? '正在同步'
          : task.kind === 'import'
            ? '正在导入'
            : task.kind === 'clouddiff'
              ? '云端对齐检查'
              : '视频迁移'
      return `${label}${taskLibSuffix.value}`
    }
    // 同步中断后折叠态也要给出常驻提示，不能继续显示「照片库已同步」；
    // 放在预览图/已同步之前，避免下载中断被后台预览图进度盖住。
    if (stats.value.sync.status === 'error') {
      return syncLocked.value ? '同步中断 · 请重新链接 iCloud' : '同步中断 · 可继续拉取'
    }
    if (scan.status === 'idle') return '等待照片库检查'
    if (scan.status === 'done' && thumbnails.status === 'preparing') {
      const percent = thumbnails.total > 0 ? Math.floor((thumbnails.processed / thumbnails.total) * 100) : 100
      return `正在生成预览图 · ${percent}%`
    }
    if (scan.status === 'done' && thumbnails.status === 'done' && thumbnails.failed > 0) {
      return `预览图失败 · ${numberFormat.format(thumbnails.failed)} 项`
    }
    if (scan.status === 'done') return '照片库已同步'
    return '照片库状态'
  })

  const statusTone = computed(() => {
    if (!stats.value) return 'idle'
    const { scan, thumbnails } = stats.value
    if (scan.status === 'error') return 'error'
    // 搬运中（导入归置 / 同步下载）也算「有活儿在跑」，顶栏圆点要跟着亮，
    // 否则文件正在往库里拷、顶栏却是个静止的「已完成」勾
    if (scan.status === 'scanning' || landingBusy.value) return 'active'
    // 对齐检查 / 迁移也在占库：圆点不能是静止的勾，否则用户以为可以随便切库
    if (stats.value.task) return 'active'
    // 同步错误终态用红色警示，且优先于预览图进度/完成态
    if (stats.value.sync.status === 'error') return 'error'
    if (thumbnails.status === 'preparing') return 'active'
    if (scan.status === 'idle') return 'idle'
    if (thumbnails.status === 'done' && thumbnails.failed > 0) return 'warning'
    return 'done'
  })

  /* ---------------- 扫描行 ---------------- */

  const scanPhase = computed<ScanPhase>(() => {
    const s = stats.value?.scan
    if (!s) return 'idle'
    if (s.status === 'scanning') return 'scanning'
    // 上一轮扫描出错比「搬运中」更值得提示：先让用户看到异常
    if (s.status === 'error') return 'error'
    if (landingBusy.value) return 'waiting'
    return s.status === 'idle' ? 'idle' : 'done'
  })

  const scanTitle = computed(() => {
    switch (scanPhase.value) {
      case 'scanning':
        return '照片库扫描中'
      case 'waiting':
        return tasks.importBusy ? '归置中 · 完成后全量对账' : '下载中 · 完成后全量对账'
      case 'error':
        return '扫描未完成'
      case 'idle':
        return '等待扫描启动'
      default:
        return '照片库扫描完成'
    }
  })

  const scanHint = computed(() => {
    switch (scanPhase.value) {
      case 'scanning':
        return '检查本机文件变化并更新图库'
      case 'waiting':
        // 搬运期间正在边落位边增量登记入库，说明文字要写清收尾阶段做什么
        return tasks.importBusy
          ? '照片按组落位后增量登记入库，归置结束后再做全量对账扫描'
          : '新文件落稳后会增量登记入库，下载结束后再做全量对账扫描'
      case 'error':
        return '本次扫描中断，资源计数可能尚未完整'
      case 'idle':
        return '后端启动后会自动检查照片库'
      default: {
        // 只有总量不够：用户刚导完一大批，最想知道的是「这次进去了多少」
        const scan = stats.value?.scan
        const added = scan?.assetsAdded ?? 0
        const base = `最近一次扫描共检查 ${numberFormat.format(scan?.totalFiles ?? 0)} 个媒体文件`
        return added > 0 ? `${base} · 新增 ${numberFormat.format(added)} 项` : base
      }
    }
  })

  const scanIconTone = computed<RowTone>(() => {
    if (scanPhase.value === 'scanning' || scanPhase.value === 'waiting') return 'active'
    if (scanPhase.value === 'error') return 'error'
    // 完成态用绿底：右侧本来就是绿色对勾，灰底 + 绿勾是两个互相矛盾的信号
    if (scanPhase.value === 'done') return 'done'
    return 'neutral' // idle：还没开始，保持中性
  })

  /* ---------------- 预览图行 ---------------- */

  const thumbPhase = computed<ThumbPhase>(() => {
    const t = stats.value?.thumbnails
    if (!t) return 'scanning'
    // 直接看 scan.status，不绕 scanPhase：这一行只关心「缩略图队列是否已有进度」，
    // 而 scanPhase 还夹着 landingBusy（搬运中→waiting）这种与本行无关的语义
    if (stats.value?.scan.status === 'scanning') return 'scanning'
    if (t.status === 'preparing') return 'preparing'
    if (t.failed > 0) return 'failed'
    if (t.total > 0) return 'ready'
    return 'empty'
  })

  const thumbnailPercent = computed(() => {
    const thumbnails = stats.value?.thumbnails
    if (!thumbnails || thumbnails.total === 0) return 100
    return Math.min(100, Math.floor((thumbnails.processed / thumbnails.total) * 100))
  })

  const thumbTitle = computed(() => {
    switch (thumbPhase.value) {
      case 'scanning':
        return '预览图'
      case 'preparing':
        return '正在生成预览图'
      case 'failed':
        return '部分预览图未生成'
      case 'ready':
        return '预览图已就绪'
      // empty：库里确实没有待生成项。搬运中说明还没有新登记的待生成项，
      // 说「已就绪」会像在敷衍，如实说「等待新照片入库」
      default:
        return landingBusy.value ? '等待新照片入库' : '暂无预览图任务'
    }
  })

  const thumbHint = computed(() => {
    switch (thumbPhase.value) {
      case 'scanning':
        return '浏览中的照片按需准备，其余项目入库后会自动加入后台队列'
      case 'preparing':
        return '用于照片墙浏览，不会修改原始照片'
      case 'failed':
        return '下方失败数量可查看文件、重试或忽略提醒'
      case 'ready':
        return '无需生成的项目会直接跳过'
      default:
        return landingBusy.value ? '新照片入库后会自动准备预览图' : '库里还没有需要生成预览图的项目'
    }
  })

  /** 预览图行图标配色：跟随 thumbPhase（不是 scan.status）——同步期间队列照常在跑时
   *  要亮成活跃蓝，否则「正在生成」配一个静默灰点，正是本次要修的错位感。
   *  ready 走 done（绿底）：完成态若还是灰点，右侧却是绿色对勾，两个信号自相矛盾 */
  const thumbnailIconTone = computed<RowTone>(() => {
    switch (thumbPhase.value) {
      case 'preparing':
        return 'active'
      case 'failed':
        return 'warning'
      case 'ready':
        return 'done'
      // scanning（防抖扫描中，前端沿用扫描态）/ empty（没有要生成的项目）都不是「完成」，保持中性
      default:
        return 'neutral'
    }
  })

  /* ---------------- 浮层大标题 ---------------- */

  /** 与顶栏 statusSummary 同口径：搬运中要照实说在忙什么，见 landingSentence */
  const headingTitle = computed(() => {
    const scan = stats.value?.scan
    if (!scan) return '正在连接照片库'
    if (scan.status === 'scanning') return '正在扫描照片库'
    if (scan.status === 'error') return '照片库扫描失败'
    if (landingBusy.value) return landingSentence(false)
    if (stats.value.sync.status === 'error') return '同步中断'
    if (scan.status === 'idle') return '等待扫描启动'
    if (thumbPhase.value === 'preparing') return '正在生成预览图'
    return '照片库已同步'
  })

  /* ---------------- 同步区 ---------------- */

  const syncRunning = computed(() => tasks.syncBusy)

  /**
   * 同步行标题。与导入行同构的一行——此前同步只有按钮下方那句 `sync-meta` 文字，
   * 而 `sync.downloaded` 这个一直在涨的计数根本没人展示（「到底下了多少」只能靠猜）。
   * 不画进度条：icloudpd 不报总数，硬算百分比是假的。
   */
  const syncRowTitle = computed(() =>
    stats.value?.sync.status === 'waiting_retry' ? '同步等待重试' : '正在同步 iCloud 照片',
  )

  /**
   * 当前库的 iCloud 链接状态（四态，判断统一走 utils/libAuth）。
   *
   * 旧写法是 `authStatus !== 'authed'` 一维判断，对「纯本地库」是错的：
   * 那种库本来就没有账号，界面却永远显示「未链接 iCloud + 登录按钮」，
   * 用户以为自己漏了一步。四态把「没绑过」和「绑了但没成功/过期」分开。
   */
  const libAuth = computed<LibAuthState>(() => libAuthState(stats.value?.library))
  /** 同步按钮锁定态 */
  const syncLocked = computed(() => !canSync(libAuth.value))
  const syncLockHint = computed(() => {
    if (!stats.value?.library) return '还没有可同步的照片库'
    switch (libAuth.value) {
      case 'local':
        return '这个库没有绑定 iCloud，只用于导入和浏览本机照片'
      case 'expired':
        return 'iCloud 会话已过期，请重新登录后再同步'
      case 'pending':
        return 'iCloud 登录尚未完成，请继续登录后再同步'
      default:
        return 'iCloud 已链接，可以同步'
    }
  })

  /** 等待重试倒计时：以服务端 retryAt 为准（索引 60s / 网络 30s 都通用） */
  const { remaining: retryCountdown, start: startRetryCountdown, stop: stopRetryCountdown } = useCountdown(60)

  /** 把 retryAt 换算成剩余秒数；缺失/非法时退回 60 秒兼容旧后端 */
  function retrySecondsFromState(sync: Stats['sync'] | undefined): number {
    if (!sync) return 60
    if (!sync.retryAt) return 60
    const ms = Date.parse(sync.retryAt) - Date.now()
    return Number.isFinite(ms) ? Math.max(1, Math.ceil(ms / 1000)) : 60
  }

  // 只在「进入等待重试 / 切换到下一次重试（retryAt 变化）」时重启倒计时；
  // 普通轮询返回同一 retryAt 时不重置，否则界面数字会卡在 29~30 不动。
  watch(
    () => {
      const s = stats.value?.sync
      return s?.status === 'waiting_retry' ? `${s.retryAt ?? 'none'}:${s.retryAttempt}:${s.retryMax}` : ''
    },
    (key, prev) => {
      if (!key) {
        stopRetryCountdown()
        return
      }
      if (key === prev) return
      startRetryCountdown(retrySecondsFromState(stats.value?.sync))
    },
    { immediate: true },
  )

  /** 状态行文案：直接显示后端人话 message，done/cancelled 给本地总结 */
  const syncDisplayText = computed(() => {
    const s = stats.value?.sync
    if (!s || s.status === 'idle') return ''
    if (s.status === 'done') return `同步完成，本次下载 ${s.downloaded} 项`
    if (s.status === 'cancelled') return '已取消'
    if (s.status === 'waiting_retry' && retryCountdown.value > 0) {
      return `${s.message} · ${retryCountdown.value} 秒后继续`
    }
    if (s.status === 'running' && s.phase === 'downloading') {
      return s.message || '正在下载…'
    }
    return s.message || ''
  })

  /** 同步中断后可恢复：非锁定态的错误终态显示「继续拉取」主按钮（内部按全量补漏） */
  const syncResumable = computed(() => {
    const s = stats.value?.sync
    return !!s && s.status === 'error' && !syncLocked.value
  })

  /** 状态行颜色：蓝=进行中 黄=等待 绿=完成 红=失败 */
  const syncStatusClass = computed(() => {
    switch (stats.value?.sync.status) {
      case 'running':
        return 'info'
      case 'waiting_retry':
        return 'warn'
      case 'done':
        return 'ok'
      case 'error':
        return 'err'
      case 'cancelled':
        return 'muted'
      default:
        return ''
    }
  })

  /** 当前库是否需要「去登录/去重登」的出口：纯本地库不给（它本来就不需要 iCloud） */
  const authNeedsLink = computed(() => {
    const s = libAuth.value
    return s === 'pending' || s === 'expired'
  })
  /** 出口按钮文案：继续登录 / 重新登录 */
  const authActionText = computed(() => libAuthAction(libAuth.value) ?? '')

  /* ---------------- 长任务 ---------------- */

  /**
   * 当前有没有长任务在跑（`stats.task` 是后端 `activeJob()` 的结果，空闲时为 null）。
   *
   * 用它而不是 `syncBusy || importBusy` 决定「全部停止」显不显示：对齐检查与视频迁移的
   * 运行态**不在** stats 的 sync/import 里（那两个窗口各自轮询自己的状态），
   * 用前者会让「正在迁移 30 个视频」时顶栏没有停止入口——恰恰是最需要停的时候。
   * 代价是只能看到一个（后端按优先级报最高的那个），但这颗按钮点下去停的是全部。
   */
  const runningTask = computed(() => stats.value?.task ?? null)

  return {
    stats,
    numberFormat,
    photoCount,
    videoCount,
    landingBusy,
    importState,
    importPercent,
    importScanning,
    importCancelling,
    importPhaseText,
    importSummary,
    importCountText,
    importCanCancel,
    landingSentence,
    taskLibSuffix,
    statusSummary,
    statusTone,
    scanPhase,
    scanTitle,
    scanHint,
    scanIconTone,
    thumbPhase,
    thumbnailPercent,
    thumbTitle,
    thumbHint,
    thumbnailIconTone,
    headingTitle,
    syncRunning,
    syncRowTitle,
    libAuth,
    syncLocked,
    syncLockHint,
    syncResumable,
    retryCountdown,
    stopRetryCountdown,
    syncDisplayText,
    syncStatusClass,
    authNeedsLink,
    authActionText,
    runningTask,
  }
}
