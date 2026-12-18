# ADR-0008：用持久化 dataVersion 作为真实数据变更信号

- 状态：已采纳
- 日期：2026-12-18
- 取代：`ADR-0002` / `ADR-0005` 中「前端以 `scan.assetsChanged` / `scan.runId` 判定是否刷新照片墙」以及体积缓存、库计数缓存以扫描轮次 `runId` 作失效依据的部分

## 背景

全项目架构级性能浪费审计发现：`scanProgress.runId` 每发起一轮扫描就自增，即使磁盘与数据库完全没变（切库后的无变化快速检查、周期检查、手动无变化检查）。但多个下游把它当成了「数据变了」的信号：

- 体积缓存 `stats.json` 以 `scanRunId` 校验，重启后即便库没变也会失配并整库重走磁盘；
- 库计数缓存的 token 含 `runId`，每次无变化扫描都让缓存失效；
- 前端 `detectScanCompletion`、疑似重复计数、设置页库列表/重复计数都跟 `runId` / `scan.status` 联动，无变化扫描也会触发重复请求；
- 反过来，非扫描态的数据变更（单条删除、重复标记、迁移改行）没有统一的版本信号，只能靠各页面各自手动刷新。

结论：「检查过」不等于「数据变了」。需要一条只在真实资产变更时推进、且跨重启保持的版本线。

## 选项

1. **继续用 `runId` 并只在终态判断 `assetsChanged`**：改动最小，但无变化也涨 `runId`，重启后体积缓存仍失配，非扫描态变更也无法驱动刷新，治标不治本。
2. **全局内存计数器**：实现简单，但重启清零，无法服务于持久化缓存（体积缓存/库计数缓存），多进程/命令行扫描也看不到。
3. **每库持久化 `app_meta.data_version` + 统一 bump 入口**：在资产数据真正变更的事务/操作里原子递增，所有下游（后端持久化缓存与内存缓存、`/api/stats`、前端轮播刷新、疑似重复计数）统一只认它；`runId` 仅保留作扫描轮次标识与进度展示。

## 决定

采用选项 3：

- **存储与 API**：`db/dataVersion.ts` 负责读写 `library.db` 的 `app_meta.data_version`：`getDataVersion(db)`、`bumpDataVersion(db)`、`readDataVersionByPath(dbPath)`（按 `dbPath` 缓存，供库列表按库取 token），测试用 `resetDataVersionCacheForTest()`；旧库无此键视为 0。`/api/stats` 顶层新增 `dataVersion`，保留 `scan.runId` / `scan.assetsChanged` 用于诊断。
- **递增时机（真实资产变更）**：
  - 扫描入库：`ingestAssets` 的 `writtenCount > 0`；孤儿删除经 `deleteAssetById`；
  - 单条删除 `deleteAssetById`（删行或清掉指向它的 `dup_of` 标记）；
  - `assets/duplicates.ts` 的 `markDuplicate` / `unmarkDuplicate` / `ignoreDuplicate` / `unignoreDuplicate` / `clearMarksPointingTo`（仅实际改行时）；
  - `migrate/candidates.ts` 的 `markAsImported`（迁移改路径/来源）；
  - 无变化快速通道不写库、不递增；缩略图状态/宽高等派生状态更新不算资产数据变更。
- **下游统一失效**：
  - 体积缓存 `stats.json` 改存 `dataVersion`（旧 `scanRunId` 格式判无效，升级后首次重算一次），重启后版本一致直接复用不重走磁盘；
  - 库计数缓存 token 改为 `扫描状态:导入状态:dataVersion`（无 `dbPath` 的显式库 id 场景只含状态），`runId` 变化不再失效；
  - 前端 `stores/tasks.ts` 以 `dataVersion` 建立基线：库切换重置基线；非扫描态版本变化直接 `assetStore.refresh()`；扫描进行中版本变化且照片墙非空时推迟到终态刷一次，墙空仍先出一屏；无变化扫描不刷新；
  - `useSuspectedDuplicates`、`LibsTab`、`SettingsView` 的取数/刷新签名改为 `dataVersion`，扫描状态跳变不再重复请求。

## 后果

- 无变化扫描、切库无变化检查不再引发体积重算、计数缓存失效、照片墙重建、重复计数重复请求；重启后体积缓存可命中。
- 非扫描态的数据变更（删除、重复标记、迁移）也能统一驱动前端刷新与缓存失效，不再依赖各页面手动补刷。
- 升级后首次启动因旧 `stats.json` 只有 `scanRunId`，体积会重算一次，属预期一次性成本。
- 新增修改资产的代码路径时必须调用 `bumpDataVersion(db)`，否则下游不会感知；约定与守卫见 `docs/架构/01-后端与数据.md`。`deleteAssetById` 在同时删行并清除指向它的重复标记时可能递增两次，版本只要求单调递增，不要求每次操作恰好 +1。