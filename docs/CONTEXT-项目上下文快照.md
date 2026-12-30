# 项目上下文快照（状态卡）

> 状态：现行  
> 最后校验日期：2026-12-30  
> 对应代码范围/提交：`main@2b45d92`（2026-12-30，MP4 纯 JS 解析模块与真实库元数据回填已验收合并；数据库迁移基线折叠与绿色离线包已在前序提交完成）  
> 唯一事实源声明：本文件只记录**易变状态**（当前分支/未提交改动、进行中任务、下一步、阻塞、待确认点、本轮入口）；长期事实已迁至 `docs/adr/`、`docs/参考/`、`docs/架构/`。每次会话结束**覆盖重写**，不追加流水账。

## 一、当前状态

- 分支与工作区：在 `main`，`feat/backfill-mp4-meta`（提交 `d21b380`、`101c742`）已验收合并为 `2b45d92` 并推送 `origin/main`，本地与远程功能分支已清理，工作区干净；前序 `feat/mp4-probe-module` 已合并为 `2901895`，`refactor/schema-baseline-fold` 已合并为 `7158114`。
- 本轮已完成（2026-12-30，MP4 解析与真实库回填，CI success）：
  - 纯 JS MP4 解析器独立为 `server/src/metadata/mp4/`，补齐多 `meta`/Apple Keys 作用域、78 字节固定头、多轨 `colr` 与 10-bit 无 `colr` 的 `colorUncertain`、Frame Cropping 尺寸、分号多值时间、`mvhd creation_time=0`、分片时长、rotation 公式、坏 box 长度兜底；全量只读审计 11,430 个视频与 ffprobe 业务差异为 0，仅 7 个 `colorUncertain` 按设计走 ffprobe 兜底（提交 `8d49a84`、`6d08eda`，合并 `2901895`）。
  - 受控回填脚本 `server/src/scripts/backfillMp4Meta.ts`（`npm run backfill:mp4-meta`，默认 dry-run，`--apply` 写前备份）及 5 个单测落地；真实库回填完成：lib1 补 50 个实况视频 `live_video_cid`、更新 36 个视频日期（14 条本地显示时间变化）、重建 7 个 `colorUncertain` 视频 HDR 封面（`data_version=144`）；lib3 补 96 个实况视频 UUID、更新 6 个日期（5 条普通视频 + 1 条实况 `live-pair-video`，`data_version=1807`）；总计 146 实况 UUID、41 普通视频日期 + 1 实况日期来源。写后复核缺口 0、FTS 日期不一致 0、7 个封面 `done` 且新旧 SHA-256 不同；再次 dry-run 待处理 0；`scripts/check.sh` 全绿，提交 `d21b380`、`101c742`，合并 `2b45d92`。
  - 清理与收尾：保留回填前原始备份 `data/cache/backups/mp4-meta-backfill-2026-12-30T06-33-21-339Z`，删除重复的第二份备份、`%TEMP%` 下测试残留（`libscope-*` 约 601 MB、`icloud-*` 约 6 MB）与助手临时产物；`library-scope.test.ts` 临时目录清理加固待评估确认。
- 前序已完成（2026-12-30）：
  - 数据库迁移基线折叠已验收合并：`meta.db` v14 基线折叠 v1~v13（最低兼容 v11），`library.db` v11 基线折叠 v1~v10（最低兼容 v10）；`runBaselineMigrations` 全新库只记基线一行、兼容旧库保留旧账本并追加基线版本，低于最低兼容版本或无账本旧库拒绝启动；旧迁移体不改只留测试夹具；`schemaSnapshot` 同构测试与真实备份临时副本验证通过；决策见 ADR-0016。
  - 真实库已随合并后代码启动自动迁移并只读复核：`meta.db` v14（账本 14 行）、`lib1/library.db` 与 `lib3/library.db` 均为 v11（各 11 行，旧账本保留），三者 `quick_check=ok`；用户已完成界面验收。
  - 绿色离线包已重打并校验：`release/iCloudPhoto-v0.1.0-win-x64.zip`（约 177 MB，2026-12-30 01:57），SHA256 实际值与 `.sha256` 一致（`ebbd8039…906ba`）；压缩包含 `icloudpd-job-runner.exe`、`icloudpd-1.37.0-windows-amd64.exe`、`server/dist` 迁移模块与 `run-server.ps1`/`启动.bat`，暂存目录 `release/stage/iCloudPhoto` 可直接用于测试。
- 上一轮已完成（2026-12-29/30，已合并推送 `origin/main`）：
  - GitHub CI 后端测试修复（合并 `6d29f29`，功能提交 `ec42665`、`574b742`）：`scripts/check.sh` 失败时输出真实失败用例与日志尾部并兼容 TAP/spec reporter；`syncProcessGuard` 测试隔离系统进程表查询避免 Windows CI 环境阻塞；`main@7158114` 之前 `6d29f29` 的 GitHub CI 已 success。
- 较早已完成（2026-12-29，已合并推送 `origin/main`）：
  - 同步子进程防孤儿最终方案（合并提交 `4cac217`，功能提交 `aeb3758`、`d8877d5`）：① 所有 icloudpd 统一经 `spawnIcloudpd` 启动，Windows 由 `icloudpd-job-runner.exe`（Job Object `KILL_ON_JOB_CLOSE`）代启，父 Node 强杀/runner 崩溃时内核终止整棵进程树；postinstall 与发布打包编译/拷贝 runner，新增 `ICLOUDPD_JOB_RUNNER_EXE`；② 新建 `core/processTree.ts` 读取系统进程表，重写 `syncProcessGuard.ts` 按 `--directory`/`--cookie-directory` 规范化全路径精确对账，支持启动清扫、`startSync` 预检、取消阻断态重试、删库前清理，杀后多轮复查，清理失败保留 `running` + 残留 PID 并阻断（不再假报「已停止」）；`deleteFlow` 清理失败 409 中止删库；`clouddiff/inventory` 对 runner 启动失败按启动错误处理；`sync_runtime` 表结构不变（v13）。
  - 文档同步：更新 `docs/架构/03-同步与多云.md`、`docs/架构/01-后端与数据.md`、`docs/参考/踩坑与实测.md`、`docs/参考/配置与环境变量.md`、`docs/CONTEXT-项目上下文快照.md` 与 `server/.env.example`。
  - 校验已通过：服务端全量 826 项（822 通过 / 4 跳过 / 0 失败）、`typecheck`、`build`；根 `format:check`、`docs:check`、`docs:build`。真实库 `lib1`/`lib3` 未触碰。
- 最近已完成（2026-12-29，第四批分层剩余项收口，已验收合并并推送 `origin/main`）：
  - 后端删库清理公开入口（`46afbc6`）：`import/index.ts` 导出 `disposeImportLibrary()`，`clouddiff/index.ts` 导出 `cancelCloudDiffForLibrary()` 与 `disposeCloudDiffLibrary()`；`libraries/deleteFlow.ts` 只经 `migrate`/`import`/`clouddiff` 的 `index.ts` 公开入口清理，删库守卫与 `core/layerBoundaries.test.ts` 同步扩展。
  - 前端任务轮询与照片墙刷新解耦（`006b35f`）：`stores/tasks.ts` 移除 `useAssetStore` 与刷新判定，只新增 `onSnapshot()` 在服务端快照到达时广播；新建 `stores/taskAssetSync.ts` 承载 ADR-0014 刷新协调策略，`App.vue` 启动/卸载释放；新增 `taskAssetSync.test.ts` 与静态守卫。
  - 五个前端大组件拆分（纯结构调整，DOM/class/接口/交互不变）：`Topbar.vue`（`9a846ed`）→ `topbar/` 三个子组件；`LibsTab.vue`（`3f60fb6`）→ `library/` 四个子组件；`VideoMigrateDialog.vue`（`72fc9cf`）→ `migrate/` 五个子组件与 `migrateLabels.ts`；`CloudDiffDialog.vue`（`03c1af2`）→ `clouddiff/` 四个子组件与 `cloudDiffHelpers.ts`；`PerformanceTab.vue`（`d171a81`）→ `performance/` 六个子组件与 `presetMeta.ts` / `performanceTypes.ts`。
  - 文档同步：`docs/设计/业务与技术能力分层-待办.md` 标记第四批完成、剩余分层项清零并改为后续约束；同步 `docs/CONTEXT-项目上下文快照.md`、`docs/README.md`、`docs/架构/index.md`、`docs/架构/04-前端.md`、`docs/参考/不做清单与产品边界.md`。
  - 校验已通过：服务端 795 项（791 通过 / 4 跳过）、`typecheck`、`build`；前端 19 文件 192 项、`build`（`vue-tsc -b && vite build`）；根 `format:check`、`docs:check`、`docs:build`。
- 上一轮已完成（2026-12-29，已合并推送 `origin/main`）：文档整理与清理（统一活文档头部日期/代码范围到 `main 5b29616`、纠正过期口径、补齐 EXIF 混合口径与分层剩余项、按用户确认清理过期归档/原型/截图；`docs:check` 与 `docs:build` 通过）。
- 最近已完成（2026-12-28~29，均已合并推送 `main` 并清理旧分支）：
  - 依赖安全与治理（ADR-0015）：后端安全依赖升级、官方 registry 生产依赖 audit 0、Node 26 LTS 基线统一；前端 B4 日常补丁；`icloudpd 1.37.0` 升级与列表不完整护栏（`listingCheck.ts`）；B8 `useLazyImage` 回归；`sync.test.ts` 时序稳定。
  - 业务与技术能力分层重构：第一批、第二批 2A/2B、第三批 3A/3B/3C 均已落地（`scanner/facade.ts`、云端删除适配上移 `icloudpd/`、共享能力下沉、`core/jobs.ts` 统一启动/删除/登录互斥、`core/libraryOperationLease.ts` 租约兜底、`core/layerBoundaries.test.ts` 依赖方向守卫）。
  - EXIF 混合口径与历史清理：iCloud 下载不传 `--set-exif-datetime`、不做收尾补写，保持原片字节一致；导入链路保留补写并限定 `EXIF:` 分组；旧补写启发式修正；两个真实库历史清理完成，`exif-icloudpd-patched` 均为 0。
  - 设置 › 性能与资源页简化（总并发占用柱状图 + 共享池上限小徽标）；`release/` 打包产物仍为更早的 `6462757` 快照。
- 真实库与数据状态：
  - 两个真实照片库 `lib1`（我的相册）、`lib3`（王凡的相册）日常仅只读浏览、禁测试写入；当前已随 `main@2b45d92` 只读复核为 `meta.db v14`（账本 14 行）与两个 `library.db v11`（各 11 行，旧账本保留），三者 `quick_check=ok`、`exif-icloudpd-patched=0`；真实 `_bak/meta` 7 份每日备份为 v11/v12，均在最低兼容范围内。2026-12-30 MP4 元数据回填后只读复核通过：两库 `live_video_cid` 缺口 0、FTS 日期不一致 0；lib1 `data_version=144`、lib3 `data_version=1807`；原始回填备份保留一份 `data/cache/backups/mp4-meta-backfill-2026-12-30T06-33-21-339Z`（约 19 MB），`%TEMP%` 测试残留与助手临时产物已清理。
  - `data/_maintenance/20261228-exif-cleanup/` 与 `%TEMP%\icloud-exif-cleanup` 已清理；正式数据仅保留 `data/PhotoLib/lib1`、`lib3` 与 `data/cache`（`_bak/meta` 为应用自带每日备份）。
  - `%TEMP%\icloud-v11-rollback\` 两份回退前临时备份已按用户确认删除。
- 运行与发布：当前 8899 / 5173 端口空闲（由用户按需启动，助手未残留服务）。`release/` 已更新为 2026-12-30 重打的 `iCloudPhoto-v0.1.0-win-x64.zip`（约 177 MB）及匹配 `.sha256`，包含展示简化、B4 更新、迁移基线折叠与 `icloudpd-job-runner.exe`。

## 二、下一步

1. 待确认的小修：`server/src/http/library-scope.test.ts` 的测试临时目录清理加固（确保关闭 DB 后删除、短暂重试、失败打印警告；只改测试代码，不改运行逻辑），待用户确认方案后新建分支实施。
2. 观察 / 排期（不主动推进）：
   - B1 前端工具链大版本：有明确驱动时联动升级（Vite 6→8、`plugin-vue` 5→6、Vitest 3→5、Pinia 2→4、vue-router 4→5）。
   - B2 后端主版本：`p-queue` 8→10、`chokidar` 5→6、`fastify-type-provider-zod` 6→7、`@types/better-sqlite3` 7→9。
   - B3 TypeScript 5.9→7：等 `vue-tsc` / `plugin-vue` 兼容成熟；B6/B7 随上游/文档站需要；A5 发版前 + 每月只读依赖巡检。
   - 分层后续约束（`docs/设计/业务与技术能力分层-待办.md`）：剩余分层项已清零，新代码继续遵守依赖方向与轮询/照片墙解耦约束。
   - 架构无谓工作排查（`docs/参考/不做清单与产品边界.md` 延后项）；性能低优先级项仅实测出现可感知瓶颈时立项。

## 三、已确认的行为边界 / 阻塞

- 改动流程硬性：L0 文档/注释/纯样式可直接改；L1/L2 先方案评估 → 用户确认 → 新建分支 → 小步在功能分支本地提交 → 自验/用户手工验收 → 用户明确授权后才合并 `main` / push / 清理旧分支。
- 数据安全：真实库 `lib1`、`lib3` 日常仅只读浏览；破坏性测试只用临时库或假库；真实库维护写入须用户明确授权，操作前停服务、备份数据库并保留账本；**真实库 schema 只跟随已合并 `main`**，未合并/已放弃迁移分支不得连接真实库。
- 页面/浏览器验证由用户手动点击反馈，助手不自行操作浏览器或截图。
- `icloudpd` 下载不传 `--set-exif-datetime`、不做收尾补写，保持 `icloud/` 原片与云端字节一致；缺日期 iCloud JPEG 由目录/mtime 兜底；导入/上传链路对 `import/` 缺日期 JPEG 补写 EXIF（`EXIF:` 组前缀、保住 mtime；上传缺原始时间禁止补写）；不启用 `--xmp-sidecar`；“方案 2”（云端原始大小/日期）已放弃，不做 iCloud 日期补全。
- 主动写云端只有两条受控路径（视频迁移、照片墙/详情页同时删除云端），均须本机变更检测与人工确认；照片墙/详情页云端删除后端调用 icloudpd 上限 10 分钟，前端超时 11 分钟，清单有未匹配项会触发 icloudpd 全库重扫（3–5 分钟量级）。
- 认证会话仍全局唯一（icloudpd 8080 端口冲突），记录 `libraryId` 并只阻塞同库目标/给出他库提示；切库不停，删库精确释放。
- 后台长任务槽位满时只排队不拒绝；视口缩略图任务最高优先；扫描 / 后台缩略图与视口缩略图共享弹性池（ADR-0010）。
- 页面没有「重新扫描」按钮；`POST /api/scan` 是 `forceReprobe` 强制全量入口。

## 四、本轮入口（先读什么）

| 想知道 | 读哪份 |
|---|---|
| AI/协作者最短入口 | 根 `AGENTS.md` |
| 文档总索引与有效性 | `docs/README.md` |
| 系统现状与架构 | `docs/架构/index.md`（5 篇）、`docs/参考/技术栈与运行环境.md` |
| 依赖治理与自研边界 | `docs/adr/0015-dependency-and-custom-code-boundaries.md`、`docs/设计/项目代码与依赖长期方案评审-2026-12-28.md` |
| 分层现状与后续约束 | `docs/设计/业务与技术能力分层-待办.md`、`docs/架构/index.md` |
| 数据根与发布决策 | `docs/adr/0006-data-root-and-portable-release.md`、`docs/adr/0011-unified-default-data-root.md`、`docs/adr/0012-remove-data-root-migration-tooling.md` |
| 多库运行时与资源调度 | `docs/adr/0007-per-library-runtime-and-adaptive-resources.md`、`docs/adr/0010-elastic-qos-resource-scheduler.md` |
| 前端视觉规范 | `DESIGN.md`、`docs/架构/04-前端.md` |
| 用户操作说明 | `docs/使用指南.md`、`docs/绿色离线包使用说明.md`、根 `README.md` |
| 产品定位 / 不做边界 | `docs/产品定位.md`、`docs/参考/不做清单与产品边界.md` |
| 配置 / API 速查 | `docs/参考/配置与环境变量.md`、`docs/参考/API.md` |
| 黑盒行为与踩坑实测 | `docs/参考/踩坑与实测.md` |
| 协作流程与用户偏好 | `docs/参考/协作约定与用户偏好.md` |
| 历史原文 / 过程文档 | `docs/archive/`（只读不改；过期项按 `docs/README.md` 约定清理） |