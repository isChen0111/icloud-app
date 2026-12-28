# 项目上下文快照（状态卡）

> 状态：现行  
> 最后校验日期：2026-12-29
> 对应代码范围/提交：`main` 已推送 `origin/main`（含历史补写清理合并 `1b3c1a8`、测试时序修复合并 `0ea8bb7`）；后续以 `git log` 为准
> 唯一事实源声明：本文件只记录**易变状态**（当前分支/未提交改动、进行中任务、下一步、阻塞、待确认点、本轮入口）；长期事实已迁至 `docs/adr/`、`docs/参考/`、`docs/架构/`。每次会话结束**覆盖重写**，不追加流水账。

## 一、当前状态

- 分支与工作区：当前在 `main`，工作区干净；`fix/icloudpd-patched-heuristic` 与 `test/stabilize-sync-spawn-error` 均已合并并删除；无其他未合并功能分支；`main` 已推送至 `origin/main`。
- 已完成（2026-12-28，均已合并 `main`）：
  - iCloud 下载不传 `--set-exif-datetime`、不做收尾补写，保持原片字节一致；导入链路保留缺日期 JPEG EXIF 补写并限定 `EXIF:` 分组（避免多余 XMP）；设置页与 ADR-0001/架构文档同步混合口径；已验收合并，全量检查通过。
  - 历史补写 EXIF 清理与识别规则修订（已验收合并 `main`，`1b3c1a8`）：lib1 102 条中 8 条与 lib3 58 条（共 66 张）用云端原片替换并同步 DB/manifest/FTS；lib1 其余 94 条经只读核对为原生照片，修正旧启发式（带 `Make`/`Model`/`Software`/XMP/曝光/GPS/实况 UUID 等原始元数据不再判为旧补写）后，将其数据库记录重分类为 `exif-datetime/high`（93 条 second、1 条 subsecond），`taken_at_*` 等字段不变；两个真实库 `exif-icloudpd-patched` 均为 0。重分类前已停服务并备份，账本与备份曾存于 `data/_maintenance/20261228-exif-cleanup/`（2026-12-29 已按用户要求清理）；验收通过：数据/接口 DTO 抽查、94 张原片解析回归（含 8 张隔离旧补写对照）、信息面板渲染、类型检查、前端 189 条测试与生产构建、格式/文档检查均通过。
  - 依赖安全与治理（ADR-0015）：后端安全依赖升级并复跑 official registry 审计归零；统一 Node 26 LTS 基线（`server` engines `>=26.0.0`、`@types/node` 26.6.12、CI `node-version: 26` + npm 12.2.3）；前端 B4 日常补丁批次（`vue` 3.5.48、`@tanstack/vue-virtual` 3.14.4、`vue-router` 4.6.5、`vite` 6.4.6、`vue-tsc` 3.4.5），`web` 生产依赖审计 0 漏洞。
  - `icloudpd` 1.37.0 升级与列表不完整护栏：固定二进制 `server/vendor/icloudpd-1.37.0-windows-amd64.exe`（22,180,233 字节，SHA256 `4e74a5f049b58f48b2f0c5f7c43ec8e79986f9ebe6273d432a714cadb14c4e1f`）；`listingCheck.ts` 识别列表数量不一致告警，退出码 0 但出现告警判 `error` 且不自动重试；`clouddiff` 清单记同类告警并判不可信。
  - 设置 › 性能与资源（`PerformanceTab.vue`）：实时并发预算只保留总并发占用柱状图，标题旁加“共享池上限”小徽标；仅在共享池上限小于总预算或降额后运行数超过上限时显示补充提示。
  - B8 自研模块补测：新增 `web/src/composables/useLazyImage.test.ts` 6 条回归（离屏不请求、排队派发现读 rev、已加载后 rev 变化换 URL、detail 绕过网格调度器、卸载取消未派发请求、`onLoadFinished` 通知调度器释放名额）。
  - `sync.test.ts` 时序稳定（2026-12-29，合并 `0ea8bb7`）：把固定等待 50ms 改为轮询 `error` 终态（上限 5s），仅改测试；`sync.test.ts` 连续 5 次通过，后端全量测试 791 通过 / 0 失败 / 4 跳过。
  - 本地清理：2026-12-29 按用户要求删除维护材料与新临时文件——`data/_maintenance/20261228-exif-cleanup/`（621.62 MB）、`%TEMP%\icloud-exif-cleanup`（42.76 MB）、测试临时目录/日志/icloudpd 下载文件（约 55 MB），合计约 719.6 MB；正式数据仅保留 `data/PhotoLib/lib1`、`lib3` 与 `data/cache`（`_bak/meta` 为应用自带每日备份）。
  - 本地清理：`release/stage`（约 445 MB）与 `release/.cache`（约 113 MB）已删除；`release/` 仅保留 `iCloudPhoto-v0.1.0-win-x64.zip`（185,543,119 字节，2026-12-28 11:19 基于 `6462757` 的打包检查产物）及 `.sha256`。
- 运行与验证口径：真实运行环境 `D:\nodejs\node.exe` v26.15.1 + npm 12.2.3（`D:\nodejs` 目录 ACL 只读，升级需管理员）；本轮验证：后端 `typecheck`、`sync.test.ts` 连续 5 次、后端全量测试 791 通过 / 0 失败 / 4 跳过、前端 189 条测试与生产构建、格式/文档检查全部通过；`web` 生产依赖审计 0 漏洞。
- 依赖现状：`server` 无待升补丁；`web` 已无待升补丁/小版本，`npm outdated` 只剩跨大版本项（`@vitejs/plugin-vue` 6.1.2、`pinia` 4.1.1、`typescript` 7.1.2、`vite` 8.4.6、`vitest` 5.1.2、`vue-router` 5.7.7）。
- 真实库状态：两个真实照片库——id 1「我的相册」、id 3「王凡的相册」（均禁测试写入）；数据根已统一为 `data/`；当前代码 schema 基线 `meta.db v12` / `library.db v10`。

## 二、下一步

1. 当前无必须收尾项：历史补写 EXIF 清理（`1b3c1a8`）与 `sync.test.ts` 时序修复（`0ea8bb7`）均已合并并推送 `origin/main`，旧分支已清理；维护材料与临时文件已按用户要求删除，正式数据保留 `data/PhotoLib/lib1`、`lib3` 与 `data/cache`。
2. 明确待办：暂无（lib1/lib3 的 `exif-icloudpd-patched` 均为 0；`sync.test.ts` 的 50ms 时序抖动已修复）。
3. 观察 / 排期（不主动推进）：
   - B1 前端工具链大版本：有明确驱动时一次联动升级（Vite 6→8、`@vitejs/plugin-vue` 5→6、Vitest 3→5、Pinia 2→4、vue-router 4→5），先改工具链再修类型/测试。
   - B2 后端主版本：`p-queue` 8→10、`chokidar` 5→6、`fastify-type-provider-zod` 6→7、`@types/better-sqlite3` 7→9。
   - B3 TypeScript 5.9→7：等 TS 7 与 `vue-tsc` / `@vitejs/plugin-vue` 兼容验证成熟后再动。
   - B6/B7 与 A5：exiftool / FFmpeg 随上游更新或格式问题触发；VitePress 仅在文档站需要时处理；每月/发版前按 A5 做只读巡检（`npm outdated` + official registry `npm audit`，不要改回镜像 registry）。
4. 暂不主动推进：业务与技术能力分层重构（`docs/设计/业务与技术能力分层-待办.md`，另出方案再动）；性能低优先级项（SQLite PRAGMA、`/api/stats` 压缩/拆分/SSE、导入有界并发、共享 observer 等，仅实测出现可感知瓶颈才立项）。
5. 下次发版 / 打包时重新执行 `npm run release`：当前 `release/` 里的 zip 基于 `6462757`，不含之后的前端展示简化与 B4 更新。

## 三、已确认的行为边界 / 阻塞

- 改动流程硬性：L0 文档/注释/纯样式可直接改；L1/L2 先方案评估 → 用户确认 → 新建分支 → 小步在功能分支本地提交（不必每次等用户说提交）→ 自验/用户手工验收 → 用户明确授权后才合并 `main` / push / 清理旧分支。
- 数据安全：真实库 `lib1`、`lib3` 日常仅只读浏览；破坏性测试只用临时库或假库；真实库维护写入须用户明确授权，操作前停服务、备份数据库并保留账本/隔离材料。
- 页面/浏览器验证由用户手动点击反馈，助手不自行操作浏览器或截图（有专门测试用例清单约定）。
- `icloudpd` 下载不传 `--set-exif-datetime`、不做收尾补写，保持 `icloud/` 原片与云端字节一致；缺日期 iCloud JPEG 由目录/mtime 兜底；导入/上传链路继续对 `import/` 下缺日期 JPEG 按规则补写 EXIF（`EXIF:` 组前缀，仅改 EXIF 段并保 mtime；上传缺原始时间禁止补写）；不启用 `--xmp-sidecar`；时区口径见 ADR-0001；历史 160 条已清理（66 张用云端原片替换，lib1 94 条原生记录重分类为 `exif-datetime/high`，两库 `exif-icloudpd-patched` 为 0；备份/账本/隔离文件在 `data/_maintenance/20261228-exif-cleanup/`）；主动写云端只有两条受控路径（视频迁移、照片墙/详情页同时删除云端），均须本机变更检测与人工确认。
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
| 数据根与发布决策 | `docs/adr/0006-data-root-and-portable-release.md`、`docs/adr/0011-unified-default-data-root.md`、`docs/adr/0012-remove-data-root-migration-tooling.md` |
| 多库运行时与资源调度 | `docs/adr/0007-per-library-runtime-and-adaptive-resources.md`、`docs/adr/0010-elastic-qos-resource-scheduler.md` |
| 前端视觉规范 | `DESIGN.md`、`docs/架构/04-前端.md` |
| 用户操作说明 | `docs/使用指南.md`、`docs/绿色离线包使用说明.md`、根 `README.md` |
| 产品定位 / 不做边界 | `docs/产品定位.md`、`docs/参考/不做清单与产品边界.md` |
| 配置 / API 速查 | `docs/参考/配置与环境变量.md`、`docs/参考/API.md` |
| 黑盒行为与踩坑实测 | `docs/参考/踩坑与实测.md` |
| 协作流程与用户偏好 | `docs/参考/协作约定与用户偏好.md` |
| 历史原文 / 过程文档 | `docs/archive/`（只读） |