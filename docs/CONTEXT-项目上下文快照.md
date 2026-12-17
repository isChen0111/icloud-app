# 项目上下文快照（状态卡）

> 状态：现行  
> 最后校验日期：2026-12-17  
> 对应代码范围/提交：分支 `refactor/per-library-runtime`（基于 `main` `47ce181`，改动尚未提交）  
> 唯一事实源声明：本文件只记录**易变状态**（当前分支/未提交改动、进行中任务、下一步、阻塞、待确认点、本轮入口）；长期事实已迁至 `docs/adr/`（含新增 ADR-0007）、`docs/参考/`、`docs/架构/`。每次会话结束**覆盖重写**，不追加流水账。

## 一、当前状态

- 当前分支：`refactor/per-library-runtime`（进行中，未 commit）；`main` 停留在 `47ce181` 并与 `origin/main` 同步。
- 已实现（代码 + 测试已绿）：
  - 彻底移除全局激活/挂载库：`meta.db` v9 删除 `libraries.active`，`libraryRuntime.ts` 只剩 `libraryPaths/libraryPathsOf/runWithLibrary`，删除 `switchFlow.ts` 与 `/api/libraries/:id/active`。
  - 每库独立运行时：连接按 `dbPath` 池化；watcher 每库 `WatcherSession`；扫描按库串行链 + 全局 `scanSlots`；`scanner/icloudpd/import/clouddiff/migrate/verdicts/queue` 状态与账本全部按 `libraryId` 分片；库首次 owner 请求经 `core/libraryLifecycle.ts` 懒初始化；删库独占锁 + 只释放目标库资源；`shutdown.ts` 逐个已激活库在其作用域内收尾。
  - 硬件资源画像与自适应：`core/resources.ts`（`detectResourceProfile`、`Semaphore`、`taskSlots`/`withTaskSlot`、`AdaptiveBackgroundController`）；缩略图交互保留槽位 + 后台 AIMD 降载；同步/导入/云对齐/迁移共用全局后台长任务槽位（满则排队不拒绝）；`scripts/run.mjs` 启动前自动设置 `UV_THREADPOOL_SIZE`（`.env`/外部环境可覆盖）；`/api/stats` 下发 `resources`。
  - 前端：`stores/librarySelection.ts` 纯前端切库（localStorage + `plib_lib` cookie + 缩略图库提示）；`tasks.thumbConcurrency = min(resources.client.thumbConcurrency, 6)`（默认 2）；各组件按 `selectedLibraryId` 判断当前库；前端测试 147 项通过、`vue-tsc -b` 通过。
  - 文档：`docs/架构/` 5 篇、`docs/adr/0007-per-library-runtime-and-adaptive-resources.md`、`docs/adr/README.md`、`docs/参考/API.md`、`docs/参考/配置与环境变量.md`、`server/.env.example`、`scripts/check-docs.mjs` 已同步，`npm run docs:check` 通过。
- 验证：后端 `tsc --noEmit` 通过；后端全量测试 650（647 pass / 0 fail / 3 skipped）；前端 vitest 147 全部通过；`npm run build` 与 `vue-tsc -b` 通过；`npm run docs:check` 通过。导入周期扫描用例的临时目录清理已改为先取消该库缩略图队列并等待在途缩略图完成，消除并发全量测试下的 `ENOTEMPTY` 偶发失败。
- 多库边界加固（2026-12-18）：修复删库与缩略图任务竞态（`clearThumbnailQueue` 取消标记在任务体开始前生效；删库等待目标库在途缩略图结束再关库删目录）；扫描排队计数纳入 `assertIdle`（排队扫描不再绕过删库/转移/删照片守卫）；管理类请求（DELETE 库/转移/改配置）不再触发懒初始化/启动扫描；`THUMB_CONCURRENCY=1` 时交互保留槽位如实为 0、调度器预留数钳制在 `total-1` 内。新增边界测试与临时副本真实扫描验证（TestPhotoLib 307 张复制到临时库扫描得到 307 资产、2013–2026 年份分布一致，源目录 SHA256 前后零变化）。
- 真实库状态：`meta.db` 真实文件仍是 **v8（尚未执行 v9 迁移）**；已通过 better-sqlite3 `backup` 生成只读临时副本验证 v9 迁移：8→9 成功、`libraries.active` 列删除、库行（id 1/7/8）保留。`library.db v10`。真实库目录（`PhotoLib/lib1`、`PhotoLib/lib6`）与 `server/cache` 仍禁止测试写入。

## 二、进行中与下一步

**当前任务：多库架构重构已完成编码与自动化验证，等待用户验收 / 授权提交与合并。**

**后续待办（按优先级）**

1. 用户验收（启动服务需注意：首次打开任一真实库会触发 `meta.db` v9 自动迁移——L2 操作：先停服务、备份 `server/cache/meta.db`（可用 `VACUUM INTO` 或停服务后复制），在临时副本验证升级/回滚，再对真实库执行；不写入照片原文件）。
2. 对真实环境做一次多库手工验收：两个浏览器/两个用户各选不同库同时浏览、同步/导入/扫描；切库不中断后台任务；`/api/stats.resources` 与启动日志资源画像正常；`npm run build` 前端构建通过。
3. 验收通过、用户明确授权后：在分支做本地小步提交（或按用户要求整理提交）→ 合并 `main` → `git push origin main` → 清理旧分支。
4. 文档校验与 Prettier 检查（`scripts/check.sh`）可选补跑；历史待办「性能审查阶段 A」见 `docs/性能审查与优化方案.md`，不要与本轮混淆。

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