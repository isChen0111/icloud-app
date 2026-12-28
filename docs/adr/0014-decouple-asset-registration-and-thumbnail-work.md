# ADR-0014：扫描登记、缩略图工作队列与照片墙刷新解耦

- 状态：已采纳（2026-12-25，分阶段实施；第 1~4 步与事件驱动修订已落地，待用户验收）
- 相关代码（现状与后续改动）：`server/src/scanner/index.ts`、`server/src/scanner/incremental.ts`、`server/src/scanner/registrationPump.ts`、`server/src/scanner/watcher.ts`、`server/src/media/livePair.ts`、`server/src/pipeline/queue.ts`、`server/src/pipeline/thumbnails.ts`、`server/src/core/resourceScheduler.ts`、`server/src/import/index.ts`、`server/src/import/fsImport.ts`、`server/src/icloudpd/sync.ts`、`web/src/stores/tasks.ts`、`web/src/stores/assets.ts`、`web/src/composables/useLazyImage.ts`
- 相关文档：ADR-0002（扫描清单与 watcher）、ADR-0008（dataVersion）、ADR-0009（搬运期暂停 watcher 与自适应预览扫描，**该决策已被本文取代**，仅存历史记录）、ADR-0010（弹性 QoS 调度）

## 背景

当前把文件变成照片墙可看的链路里，有两处职责混在一起：

1. **缩略图入队绑在扫描收尾上**。`runScan()` 的正常路径和无变化快路径都会调用 `finishThumbnails()`：全表查询 `thumb_status='pending'`、做缓存对账、`beginThumbnailBatch()` 重开内存批次、再逐个 `enqueueAsset()`。扫描开始还会 `resetThumbnailProgress()`。结果是：新资产只有在整轮扫描结束（或预览扫描派发的一轮扫描结束）时才集中入队；同步/导入期间的预览扫描反复触发批次重置与集中入队，形成“脉冲式预热”；扫描既负责资产登记，又兼职缩略图任务总调度。
2. **照片墙刷新粒度太粗**。前端轮询只认持久化 `dataVersion`；`dataVersion` 变化时调用 `assetStore.refresh()`，清空全部分页缓存并重新拉取当前视口覆盖的分页。扫描/登记写入会推进 `dataVersion`，所以边下载边扫描时，当前视口会在缩略图逐个加载的过程中被整页清空、重新挂载；正在加载的缩略图被打断并出现骨架闪烁。缩略图完成本身不推进 `dataVersion`，但“资产列表更新”和“缩略图就绪”仍缺少清晰的前端分层。

2026-12-25 讨论确认两条边界：

- **A**：缩略图任务池首期只承载缩略图/派生资源任务，不接管入库探测、实况配对、元数据提取等登记工作；
- **B**：缩略图完成不刷新照片墙；资产列表变化时合并更新，缩略图只替换对应单图。

同时确认正式照片库恢复采用“保留原始文件资源 + 迁移台账，数据库与缩略图从新生成”的方案。

## 选项

1. **保持现状，在扫描收尾上做局部优化**：改动最小，但“扫描即任务总入口”和“整视口清空重拉”两处耦合仍在，边下载边看时的脉冲预热和刷新打断问题无法根治。
2. **一步做成通用任务平台**：新建通用 `work_items` 表，把探测、配对、登记、缩略图、转码、删除、迁移全部做成带依赖的任务，引入独立 worker 进程或 Redis/BullMQ。形态统一，但当前只有缩略图这一种高并发派生任务，没有第二种真实需求，过早引入 DAG、跨进程队列和中间件会显著增加复杂度和故障面。
3. **窄范围解耦（采纳）**：数据库资产表是唯一事实源；扫描/登记写入资产时标记待生成并唤醒队列；任务池首期只收缩略图/派生任务，从数据库 pending 懒加载；调度器继续用现有 `resourceScheduler` 的统一预算与优先级车道；前端把“资产列表变更”和“单图缩略图就绪”分开处理，列表合并更新、单图原地替换；扫描保留索引与对账职责。

## 决定

### 1. 分层与事实源

- 职责按“生产/发现 → 资产登记 → 缩略图工作队列 → 资源调度 → 缩略图执行 → 前端消费”划分，但**不拆独立服务、不引入 Redis/BullMQ、不新建通用任务表**；各层先保持在现有单进程与现有文件结构内，以入口函数和职责边界收口。
- `library.db` 的 `assets` 表是唯一事实源；内存任务队列只是可重建的调度投影。`thumb_status='pending'` 作为持久待办标记，进程重启、登记后或队列空闲时从数据库分批懒加载 pending。
- 首期不改数据库表结构。任务修订号校验优先复用已有的 `file_size` + `file_mtime`（源文件签名）与资产 id、库标识；后续若确需新列，按项目规则追加 v11 及以后迁移，并先在正式库副本验证。
- 缩略图进度按数据库 `pending / done / error` 状态统计，不再依赖 `beginThumbnailBatch()` / `resetThumbnailProgress()` 的内存批次账本，也不由扫描开始时重置。

### 2. 登记与触发

- 资产登记（探测、实况配对、写 `assets`、推进 `dataVersion`）仍由扫描/登记模块负责；登记成功后在同一事务语义内标记待生成，并唤醒缩略图队列。
- 扫描收尾不再调用 `finishThumbnails()` 做全库 pending 入队；缓存对账改为队列加载待办时或独立对账时完成。
- 扫描保留索引器与对账器职责：首次全量、启动恢复、watcher 漏事件/溢出补偿、外部手动改目录、重命名/删除对账、孤儿缩略图清理均不能移除；watcher 是快速提示，周期/全量对账是正确性保证。
- 同步/导入后续接**增量登记适配器**：导入用 `fsImport` 已有 `onFileSettled` 触发增量登记；iCloud 同步的自适应预览扫描由“调用完整 `runScan`”改为“只对 diff 中新增/变化的文件做增量登记”，收尾仍保留一次全量对账扫描。搬运期间内部暂停 watcher 以省 stat 开销的实现可以保留，但不再依赖用户可见的“同步 / 导入时实时刷新”开关来做发现策略；该开关在增量登记落地并验收后移除。

### 3. 缩略图任务池与优先级

- 首期任务池只处理缩略图（`size='grid'`）等派生资源，不把入库探测/配对放进任务池；后续要加预览图、转码等派生任务时，再按同一契约扩展任务类型。
- 同库同资产同档位只保留一份生成工作；视口请求到达时优先处理/提升已有任务（尚未开始的排队任务可提升为交互优先级，正在执行的不抢占，等待同一 in-flight 结果，不重复生成）；用户划走视口时取消尚未开始的视口任务。
- 继续复用 `resourceScheduler` 的统一计算预算与车道：交互/视口 > 扫描 > 后台缩略图；非抢占、work-conserving；扫描与后台缩略图共享动态池。调度器统一管理所有吃 CPU 的工作，不只管预热并发。
- 删除资产时取消该资产尚未执行的缩略图任务并清缓存；迁移/覆盖导致资产内容变化时按资产变更出口重置 pending；所有执行前校验库标识 + 资产 id + 文件签名，旧修订任务直接跳过，避免串库或旧缩略图覆盖新内容。

### 4. 前端消费与刷新

- 轮询继续负责状态数字与发现资产版本变化，但“缩略图队列进度”不再驱动照片墙刷新；缩略图完成不推进 `dataVersion`，也不触发 `assetStore.refresh()`。
- `/api/thumb` 保持按需读取消路径：格子进入视口时请求，后端命中缓存直接返回；未命中则走交互优先任务并等待结果返回；后台已预热则直接命中。单图失败只在对应格子显示失败/占位，不影响整面墙。
- 资产列表变化（新增、删除、日期/排序变化）仍需更新列表，但清空全部分页并重新拉取的旧 `refresh()` 改为**合并更新**：保留已有页、滚动位置和已加载图片，只合并变化项；新资产出现时可先显示占位图。
- 前端刷新入口与后端通知仍需区分“资产列表已变”和“单图缩略图就绪”两类事件；不能因为缩略图任务完成而重新挂载整个照片墙。

### 5. 实施阶段与验收门

- **第 0 步（文档）**：本 ADR 定稿；各架构文档在对应阶段代码落地时同步，不提前把未实现行为写成现状。
- **第 1 步（后端解耦）**：拆开扫描收尾入队；从 DB pending 懒加载；进度改 DB 统计；加入修订号/幂等/取消保护；补扫描结束不再批量入队、重启恢复 pending、重复入队不重复生成等测试。
- **第 2 步（前端合并与单图替换）**：拆开资产版本更新与单图缩略图加载；分页合并更新；缩略图完成不整墙刷新；补新增一项不重挂载其他格子、滚动取消恢复等测试。
- **第 3 步（增量登记）**：import 的 `onFileSettled` 与 sync 的预览扫描接增量登记；保留收尾全量扫描兜底；观察队列平稳性与最终完整性。
- **第 4 步（收尾）**：移除“同步 / 导入时实时刷新”开关及对应配置项（或仅保留内部暂停监听的实现），清理旧批次账本与扫描收尾入队路径，更新文档和回归测试。
- 每步开始前按项目流程确认影响范围；代码改动在新建分支进行，测试和验收通过并获得明确授权后才提交、合并、推送，合并后清理旧分支。不引入自动“恢复/搬迁正式备份”的应用代码。

### 6. 正式数据恢复配套约束

- 正式照片库备份目录保持只读，不作为运行目录；恢复时保留 `PhotoLib/` 原始媒体文件与 `cache/lib1/migrate-batches/*.json` 迁移台账，重建 `library.db`、缩略图和其他缓存。
- 迁移台账按资产 id 记录，重建后 id 会变化，恢复时按台账里的 `toPath`（相对库根路径）回填新资产 id，并保留 `moved/cloudDeleted` 历史状态。
- 重复照片的人工标记（`dup_of` / `dup_ignored`）不保留；重建后重新跑疑似重复检测，人工再确认。已知正式备份迁移台账共 6 条，全部为 `moved` + `cloudDeleted=true`，无待补搬项。

## 后果

- 缩略图入队不再由扫描结束时间决定；下载/导入期间新资产登记后即可持续进入队列，配合调度器更接近平稳流水线，减少“闲一段、忙一阵”的脉冲预热。
- 照片墙列表更新与缩略图加载分开：单张缩略图完成只替换单图，不再用整视口清空重拉来带出资源，减少骨架闪烁和加载被打断；资产列表变化时保留已加载内容。
- 数据库 pending 状态在进程重启后仍可恢复；进度口径与数据库一致；删除/覆盖/迁移时旧任务不会写坏新资产；跨库隔离和优先级沿用现有调度器。
- 任务池首期范围窄，不能一步解决“所有后台任务统一编排”；但避免了没有第二种真实需求时先造任务平台和中间件的过度设计。后续要加预览图/转码时，沿用“数据库待办 + 内存队列 + 统一预算 + 执行器”即可扩展。
- 需要新增/调整的测试与验收：扫描收尾不再批量入队；重启恢复 pending；同一资产交互请求与后台任务去重/提升；修订号变更后旧任务跳过；分页合并更新不重挂载未变项；缩略图完成不触发列表刷新；下载中队列不脉冲、最终对账完整。
- 架构文档（`docs/架构/01-后端与数据.md`、`02-媒体处理.md`、`03-同步与多云.md`、`04-前端.md`）在本 ADR 对应阶段代码落地后同步更新；在代码落地前，文档仍以当前 `main` 实现为准。
- 正式库恢复不再为旧数据库结构做兼容包袱：只保留媒体文件与迁移台账，重建后首次全库缩略图预热可用于真实验收新链路的平滑预热与视口优先行为；已知“曾迁移”标记不丢失，重复确认需人工重跑。

## 实施修订（2026-12-25，事件驱动登记与实况联合配对）

> 本节记录第 3/4 步落地时对上面「决定 2」中“同步按清单 diff / 保留秒级退避预览扫描”说法的修订，以本节为现状准绳。

- **发现方式改为事件驱动**：删除 `scanner/previewScan.ts`、`IMPORT_SCAN_EVERY_FILES`、`IMPORT_SCAN_MIN_INTERVAL_MS` 及用户可见的“同步 / 导入时实时刷新”开关（`pauseWatcherDuringTransfer` API 字段与 UI 一并移除；`meta.db` 历史列已由 v12 迁移删除）。
  - 导入：`fsImport` 按资产组（主图 + 可选实况视频）全部落位后回调 `onAssetSettled(landedPaths)` → `scanner/registrationPump.ts`（空闲 150ms 合批、单飞去重、失败回调不阻塞）→ `runIncrementalRegister('import', batch)`；watcher 搬运期原地切到落位采集并过滤自身 `import/` 目标根，收尾先原地切回普通监听，再 `flush()`、完整 `runScan('import')` 兜底。
  - 同步：进程启动前把本库 watcher 原地切为落位采集模式（`startWatcher(lib, { onSettledFiles })`，不关闭底层监听），仍按 size/mtime 连续 2 秒稳定且非只读访问识别落位文件，只把媒体绝对路径交给同一个投递泵 → `runIncrementalRegister('sync', batch)`；收尾先原地切回普通监听 → `flush()` → `runScan('sync')` 兜底。
  - 原因：实测首轮 5 项/2 秒、后续翻倍到 100 项/20 秒的退避阈值让下载期间只在最初两批登记，约 166 个文件达不到下一轮阈值，表现为照片墙、状态数量和缩略图执行器长时间不动，取消后的收尾扫描才集中入库。增量登记已按路径处理，合批只需毫秒级。
- **`runIncrementalRegister(source, relPaths, options)` 只接收显式路径**，不再按 manifest diff 扫描未传入文件；`ingestAssets` 返回 `writtenPaths` 供同步清单行。
- **实况主图/视频分批到达的联合配对**：`incremental.ts` 在探测前用库内 `assets` 建立配对索引（同路径 / `livePairingKey` 同目录基名 / 非空 UUID），把命中相关行整行（主图 + 伴生视频）拉进候选，复用 `pairLiveAssets` 规则联合配对：先 HEIC 后 MOV 在原照片行补 `live_video`（保留 id/缩略图）；先 MOV 后 HEIC 或历史拆分行合并为 live、删除旧独立视频行并补回清单签名；同批到齐直接一条 live；两侧 UUID 都存在且冲突时不配对。旧独立视频行缺少签名时标记清单不完整，由收尾完整扫描重建。
- **状态字段命名**：同步/导入状态字段为 `watcherCollecting`（原 `watcherPaused`，已在发布前清理批次改名），语义为“watcher 处于落位采集模式而非暂停”；前端已移除“已暂停目录监听，期间定时刷新预览”文案。
- **实况配对顺序与已知边缘情况**：icloudpd 1.36.2 单进程逐张处理，先下载主图再下载实况 MOV，因此正常拉取时主图先以普通照片短暂出现，MOV 落稳后在同一条照片行补上 `live_video`（保留 id 与已生成的缩略图）；导入/上传按资产组同批回调登记。仅当视频先于主图到达（如手动只拷入 MOV、第三方工具乱序落盘）时，MOV 会先作为独立视频登记并可能白做一次视频封面抽帧，随后被配对合并删除旧行；首期不增加配对宽限期，作为已知边缘情况保留，后续若乱序场景变多再评估在增量登记层加短宽限期。
- 后续项状态（2026-12-26 更新）：`scan_fingerprint_v1` 兼容写入已随发布前加固删除；同库互斥与 watcher 收尾监听盲窗口已由 `core/libraryOperationLease.ts` 与「监听常驻 + 原地切模式 + dirty 补扫」解决（详见下文两次修订）；历史列 `pause_watcher_during_transfer` 已由 `meta.db v12` 删除，状态字段已改名为 `watcherCollecting`；`migrate`/`clouddiff` 评估结论为不统一接事件驱动增量登记，而是纳入同库操作租约、迁移改为 watcher 维护模式（详见 2026-12-26 修订）。

## 实施修订（2026-12-25，发布前加固：同库搬运租约与监听常驻）

- **同库搬运租约领域化**：新增 `core/libraryTransferLease.ts`，按 `libraryId` 原子抢占（`sync` / `import` 两类写者），冲突立即拒绝不排队并返回既有 409 人话文案。同步在 `startSync` 返回前持有、终态（`done/error/cancelled`）或销毁运行时释放；本地导入由 `startLocalImport` 持有；上传导入由路由在开始接收 multipart 文件流前预占，失败/中断由路由 `finally` 释放，成功交给 `startUploadImport` / 流水线在终态释放。跨库互不影响；后续 `migrate`/`clouddiff` 可复用。
- **watcher 常驻与收尾顺序**：`WatcherSession.start` 在已监听且模式不同时改为**原地切换**——保留底层 `handle`、代数 `gen` 与 `pendingWrites`，普通模式重建 `WatcherScheduler`、采集模式可带 `ignorePath` 过滤自身写入根并更新采集回调；不再 `stop→start`。同步收尾与导入收尾都改为「先原地切回普通监听 → flush 投递泵 → `runScan` 全量对账」，扫描期间的新写入由普通 watcher 累积 dirty，扫描结束后由 `WatcherScheduler` 自动补扫一轮；`stopWatcher()` 只用于停监听/删库/退出/测试，不再用于搬运收尾。导入搬运阶段也保持监听常驻（采集模式 + 过滤 `import/` 目标根），不再停 watcher。
- **移除旧指纹兼容写入**：删除 `scanner/fingerprint.ts`、`fingerprint.test.ts`、`collect.ts` 的 `fingerprint` 字段与 `scanner/index.ts` 扫描末尾的 `saveStoredFingerprint` 调用；`media_manifest` 是扫描跳过与增量判断的唯一事实源。回归测试钉住扫描后 `app_meta` 不再出现 `scan_fingerprint_v1`。
- **发布前清理批次（`meta.db v12` 与字段改名）**：`metaMigrations.ts` 追加 v12 删除 `libraries.pause_watcher_during_transfer` 历史列（`LibraryRow`、测试夹具与文档同步移除）；同步/导入状态的 `watcherPaused` 改名为 `watcherCollecting`，后端内存状态 `SyncRuntime.watcherCollecting` 同步改名，API、前端类型、测试夹具与文档统一更新。

## 实施修订（2026-12-26，租约扩展到四类操作与迁移监听常驻）

- **每库操作租约**：`core/libraryTransferLease.ts` 更名为 `core/libraryOperationLease.ts`，覆盖 `sync` / `import` / `migrate` / `clouddiff` 四类操作；API 为 `acquireLibraryOperation` / `libraryOperationHolder` / `operationConflictMessage` / `resetLibraryOperationLeasesForTest`。仍按 `libraryId` 原子抢占，同类或跨类冲突立即 409（不排队），文案包含冲突操作与请求动作；不同库互不影响。
  - `migrate`：预检（`precheckWithState`）、执行（`startApply`）、补搬（`startMoveFixups`）在领域入口获取租约，设置批状态前失败立即释放，后台任务链 `.catch(...).finally(...)` 终态释放，覆盖路由检查与后台启动之间的空隙。
  - `clouddiff`：`startCloudDiff` 在认证/扫描校验通过后获取，`applyCleanup` 每次执行清理获取并在 `finally` 释放；后台 job 真正结束（含异常/取消）才释放。
  - 路由层守卫仍保留用于提前提示；领域层租约作为最终正确性守卫。
- **迁移 watcher 维护模式**：`WatcherOptions` 新增 `deferScans?: boolean`；`migrate` 的 `runFixupJob` / `runApplyJob` 搬迁段不再 `stopWatcher()` → `startWatcher()`，而是让本库 watcher **原地进入维护模式**（不换 handle、不递增代数）：
  - 每次 `moveOne` 前 `markSelfMutations([源路径, 目标路径])`（TTL 30s），native/chokidar 的 add/change/unlink 与 `pendingWrites` 均检查并忽略自身搬迁路径。
  - 维护模式下不派发扫描，只把真正的外部文件级事件累积为 `deferredDirty`（忽略 Windows 写文件时父目录的 change 与目录事件）；退出时原地切回普通监听，由调度器把 deferred dirty 转为一轮补扫，随后仍保留定向校验 + 必要时全库扫描兜底。
  - `stopWatcher()` 只用于停监听/删库/退出/测试。新增 `watcher.test.ts` 维护模式实测与 `migrate/lease.test.ts`、`clouddiff/lease.test.ts` 租约集成测试。