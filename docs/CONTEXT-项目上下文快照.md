# 项目上下文快照（状态卡）

> 状态：现行  
> 最后校验日期：2026-12-18  
> 对应代码范围/提交：分支 `refactor/runtime-hardening`（基于 `main` `36fa8a9`，按风险项小步本地提交，未推送）  
> 唯一事实源声明：本文件只记录**易变状态**（当前分支/未提交改动、进行中任务、下一步、阻塞、待确认点、本轮入口）；长期事实已迁至 `docs/adr/`（含新增 ADR-0007）、`docs/参考/`、`docs/架构/`。每次会话结束**覆盖重写**，不追加流水账。

## 一、当前状态

- 当前分支：`refactor/runtime-hardening`（基于 `main` `36fa8a9`，未推送）；`main` 本地领先 `origin/main` 2 个提交。
- 已实现（代码 + 测试已绿）：
  - 彻底移除全局激活/挂载库：`meta.db` v9 删除 `libraries.active`，`libraryRuntime.ts` 只剩 `libraryPaths/libraryPathsOf/runWithLibrary`，删除 `switchFlow.ts` 与 `/api/libraries/:id/active`。
  - 每库独立运行时：连接按 `dbPath` 池化；watcher 每库 `WatcherSession`；扫描按库串行链 + 全局 `scanSlots`；`scanner/icloudpd/import/clouddiff/migrate/verdicts/queue` 状态与账本全部按 `libraryId` 分片；库首次 owner 请求经 `core/libraryLifecycle.ts` 懒初始化；删库独占锁 + 只释放目标库资源；`shutdown.ts` 逐个已激活库在其作用域内收尾。
  - 硬件资源画像与自适应：`core/resources.ts`（`detectResourceProfile`、`Semaphore`、`taskSlots`/`withTaskSlot`、`AdaptiveBackgroundController`）；缩略图交互保留槽位 + 后台 AIMD 降载；同步/导入/云对齐/迁移共用全局后台长任务槽位（满则排队不拒绝）；`scripts/run.mjs` 启动前自动设置 `UV_THREADPOOL_SIZE`（`.env`/外部环境可覆盖）；`/api/stats` 下发 `resources`。
  - 前端：`stores/librarySelection.ts` 纯前端切库（localStorage + `plib_lib` cookie + 缩略图库提示）；`tasks.thumbConcurrency = min(resources.client.thumbConcurrency, 6)`（默认 2）；各组件按 `selectedLibraryId` 判断当前库；前端测试 147 项通过、`vue-tsc -b` 通过。
  - 文档：`docs/架构/` 5 篇、`docs/adr/0007-per-library-runtime-and-adaptive-resources.md`、`docs/adr/README.md`、`docs/参考/API.md`、`docs/参考/配置与环境变量.md`、`server/.env.example`、`scripts/check-docs.mjs` 已同步，`npm run docs:check` 通过。
- 验证：后端 `tsc --noEmit` 通过；后端全量测试 650（647 pass / 0 fail / 3 skipped）；前端 vitest 147 全部通过；`npm run build` 与 `vue-tsc -b` 通过；`npm run docs:check` 通过。导入周期扫描用例的临时目录清理已改为先取消该库缩略图队列并等待在途缩略图完成，消除并发全量测试下的 `ENOTEMPTY` 偶发失败。
- 多库边界加固（2026-12-18）：修复删库与缩略图任务竞态（`clearThumbnailQueue` 取消标记在任务体开始前生效；删库等待目标库在途缩略图结束再关库删目录）；扫描排队计数纳入 `assertIdle`（排队扫描不再绕过删库/转移/删照片守卫）；管理类请求（DELETE 库/转移/改配置）不再触发懒初始化/启动扫描；`THUMB_CONCURRENCY=1` 时交互保留槽位如实为 0、调度器预留数钳制在 `total-1` 内。新增边界测试与临时副本真实扫描验证（TestPhotoLib 307 张复制到临时库扫描得到 307 资产、2013–2026 年份分布一致，源目录 SHA256 前后零变化）。
- 真实库状态：用户已启动新版本，真实 `meta.db` 已完成 v9 自动迁移（`libraries.active` 已移除）；迁移前备份保存在仓库外 `F:\Agent Program\icloud-app-agent\backups\meta-v8-20261217`。当前真实库为 4 个：id 1「我的相册」（真实数据，禁测试写入）、id 7「测试照片库」、id 8「相册」、id 9「w d」（后三个均为来自 TestPhotoLib 的假数据）。`library.db v10`。真实库目录与 `server/cache` 仍禁止测试写入。

## 二、进行中与下一步

**当前任务：多库架构重构已完成验收、合并；文档漂移已同步，多库边界与风险已写入 `docs/架构/index.md`；待排期处理优先风险。**

**后续待办（按优先级）**

1. `scripts/check.sh` 的 Prettier 全仓检查仍有 43 个分支内既有文件格式告警（未处理，避免扩大本轮 diff）；需要时统一执行 `npm run format` 后单独提交文档/格式化改动。
2. 历史待办「性能审查阶段 A」见 `docs/性能审查与优化方案.md`，与本轮多库重构无关。
3. 真实库 `lib1` 仅做只读浏览；任何破坏性测试继续使用临时副本或假库 7/8/9，`TestPhotoLib` 仅作只读源（基线清单在 `backups\test-baseline-20261218\TestPhotoLib.sha256`）。
4. **架构级性能审查待办**：以多库架构消除切库扫描为教训，评估其它模块是否也存在「架构/流程制造不必要工作」的同类坑（重复扫描、重复刷新、重复计算、重复请求、无谓全量重建等），先消除不必要工作，再优化必要工作。
5. **分支 `refactor/runtime-hardening` 进行中**：① 离线包 `scripts/release/run-server.ps1` 已补 `UV_THREADPOOL_SIZE` 注入（按与 `run.mjs` 相同优先级，启动日志输出实际值；三条优先级场景已验证）；② `libraryPaths()` 已改严格模式：无作用域一律抛 `LIBRARY_SCOPE_MISSING`；并按用户要求彻底移除运行时默认路径与 `NODE_TEST_CONTEXT` 测试回退，测试辅助迁到 `src/test-utils/libraryScope.ts`（不进生产构建，单测通过 `testInLibrary()` 建立作用域），`libraryRuntime.test.ts` 增加源码守卫禁止回退后门回归；③ 低配缩略图调度临时副本实测通过（60 张 JPG，交互 5 张 53–80ms，未复现需要加跨类别总闸的实证，暂不加复杂度）；④ 删库清理新增静态守卫 `libraries/deleteFlow.guard.test.ts`（所有 `dispose<X>(libraryId)` 导出必须接入 deleteFlow，关键步骤不可移除）；待本分支最终验证后统一验收合并。
6. **业务与技术能力分层重构（后续，暂不实施）**：目标是把业务用例编排与技术能力（扫描对账、日期解析兜底、媒体转码/缩略图、目录监听、硬件资源调度等）分开，技术能力不反向依赖业务模块，便于独立优化与复用；详见 `docs/设计/业务与技术能力分层-待办.md`。等当前性能优化收尾后再按小批次评估。

## 三、已确认的行为边界 / 阻塞

- 改动流程硬性：先方案评估 → 用户确认 → 从最新 `main` 新建分支；开发中可在功能分支做小步本地 commit（不 push、不合并 `main`）→ 测试 + 用户验收 → 用户明确授权后才合并 `main` / 推送 / 清理分支。
- 页面没有「重新扫描」按钮；`POST /api/scan` 是 `forceReprobe` 强制全量入口。
- 真实库（`PhotoLib/lib1`、`PhotoLib/lib6` 等）与 `server/cache` 禁止写入型实验；性能验证只读或用临时库。
- `icloudpd` 下载参数以 `--set-exif-datetime` 为准，不启用 `--xmp-sidecar`；时区口径见 ADR-0001。
- 认证会话仍全局唯一（icloudpd 8080 端口冲突），但记录 `libraryId` 并只阻塞同库目标/给出他库提示；切库不停，删库精确释放。
- `tasks.maxConcurrent` 槽位满时只排队不拒绝；交互缩略图槽位固定保留，不参与后台降载。

## 四、本轮入口（先读什么）

| 想知道 | 读哪份 |
|---|---|
| AI/协作者最短入口 | 根 `AGENTS.md` |
| 文档总索引与有效性 | `docs/README.md` |
| 系统现状与架构 | `docs/架构/index.md`（5 篇）、`docs/参考/技术栈与运行环境.md` |
| 多库运行时与资源调度决策 | `docs/adr/0007-per-library-runtime-and-adaptive-resources.md` |
| 用户操作说明 | `docs/使用指南.md`、根 `README.md` |
| 产品定位 / 不做边界 | `docs/产品定位.md`、`docs/参考/不做清单与产品边界.md` |
| 长期决策 | `docs/adr/README.md`（0001~0007） |
| 配置 / API 速查 | `docs/参考/配置与环境变量.md`、`docs/参考/API.md`（`npm run docs:check` 校验） |
| 黑盒行为与踩坑实测 | `docs/参考/踩坑与实测.md` |
| 协作流程与用户偏好 | `docs/参考/协作约定与用户偏好.md` |
| 历史原文/过程文档 | `docs/archive/`（只读；含旧架构 HTML、扫描/日期设计、文档治理方案与治理前 CONTEXT） |
| 性能优化台账 | `docs/性能审查与优化方案.md` |