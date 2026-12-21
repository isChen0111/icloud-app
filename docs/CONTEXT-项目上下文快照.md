# 项目上下文快照（状态卡）

> 状态：现行  
> 最后校验日期：2026-12-21  
> 对应代码范围/提交：main（合并 `fix/clouddiff-guard-and-copy`：`2893749`、`7a2fa7d`；文档校对 `48ab66a`；本地未 push）  
> 唯一事实源声明：本文件只记录**易变状态**（当前分支/未提交改动、进行中任务、下一步、阻塞、待确认点、本轮入口）；长期事实已迁至 `docs/adr/`、`docs/参考/`、`docs/架构/`。每次会话结束**覆盖重写**，不追加流水账。

## 一、当前状态

- 当前分支：`chore/standardize-backend-build`（基于 `main` `295e548`）；另有 `chore/prettier-format`（`4769f12`）已做完全仓格式化待确认合并。
- 本次待验收：后端构建/启动规范化——`server` 新增 `build` 脚本，`start` / `scan` / `admin:reset` 改跑 `server/dist` 构建产物（不依赖 `tsx`），`dev` 保留 `tsx watch`；`scripts/build-release.ps1` 复用 `npm run build`；相关文档同步。
- 本次合并内容：对齐启动检查 `isMigrateBusy()`，与迁移互斥补齐为双向；对齐检查窗口、关于页与 `DESIGN.md` §5.14 文案统一为「云端独有仅展示、补下载走同步」。
- 本地领先 `origin/main`（`origin/main` 仍在 `a07bf79`），尚未 push：`48ab66a` 文档校对、`2893749` 互斥修复、`7a2fa7d` 文案统一、`295e548` 合并提交及当前分支提交。
- 多库独立运行时 + 弹性 QoS 资源调度 + 机器级性能预设已落地并推送：每库独立连接/watcher/状态/队列，库首次 owner 请求懒初始化；前端切库为纯前端视图切换；`core/resourceScheduler.ts` 以总计算预算 + 全共享弹性池 + 视口缩略图任务最高优先调度，自动 / 性能档不固定预留、保守档共享池上限少 1 格；性能预设 `auto` / `conservative` / `performance` 存 `meta.db` 的 `app_settings`（细节见 ADR-0010 与 `docs/参考/配置与环境变量.md`）。
- 三批前端视觉统一已完成、经用户验收、合并 `main` 并推送 `origin/main`：设置中心（`2140a2c`）、主界面外壳与认证流程（`2fa5906`）、照片墙与详情区（`a07bf79`）；固定浅色单主题，公共 token 在 `web/index.html :root`，公共按钮在 `web/src/styles/ui.css`；三份迁移计划已按约定移入 `docs/archive/`；`DESIGN.md` §11 剩余“抽取通用结构样式（page-head / card 等）”已由用户确认跳过（2026-12-21），不再是待办。
- 架构级性能优化本轮已收口（2026-12-18）：
  - 数据变更与前端刷新：持久化 `dataVersion` 取代 `runId` 作为真实变更信号（ADR-0008）；照片墙增量刷新 + 搜索态请求去重；疑似重复评审按版本缓存 + `/api/duplicates/counts` 共享轻量计数；空间释放页复用外壳库列表、轮询空闲降频。
  - 扫描 / 同步 / 导入：同步/导入搬运期间暂停本库 watcher + 自适应预览扫描（首屏快、后续稀，收尾全量扫描后恢复监听，ADR-0009）；MP4/MOV/M4V 扫描探测默认纯 JS 快路径（字段缺失/异常/抽样不一致回退 ffprobe）；无变化扫描跳过旧元数据加载；watcher 稳定后与 `media_manifest` 比对，忽略仅访问时间变化的只读事件。
  - 缩略图与查询：缩略图缓存命中直出不占生成队列、前端缩略图并发按总计算预算与预设上限下发；资产 DTO 整页共享台账读取、详情邻居行值索引查询、迁移台账按库缓存、缩略图 pending 合并查询。
- 原性能审查底稿与未做项：已归档 `docs/archive/性能审查与优化方案-2026-12-17.md`；剩余低优先级项不主动推进，只有实测出现可感知瓶颈时再单独立项评估。
- 真实库状态：4 个库——id 1「我的相册」（真实数据，禁测试写入）、id 7「测试照片库」、id 8「相册」、id 9「w d」（后三个均为来自 `TestPhotoLib` 的假数据）。真实库目录与 `server/cache` 仍禁止测试写入；当前代码 schema 基线 `meta.db v11` / `library.db v10`（真实库以服务启动自动迁移后的实际版本为准）。

## 二、进行中与下一步

**进行中：`chore/standardize-backend-build` 等待用户验收（后端生产运行改为先 build 再跑 dist）；`chore/prettier-format` 格式分支待确认合并。**

后续待办（按优先级）：

1. **业务与技术能力分层重构（暂不实施）**：把扫描对账、日期解析兜底、媒体转码/缩略图、目录监听、硬件资源调度等技术能力与业务编排分层，详见 `docs/设计/业务与技术能力分层-待办.md`；动手前另出方案与影响评估。
2. **性能低优先级项（不主动推进）**：SQLite PRAGMA/语句缓存、`/api/stats` 压缩/拆分、导入有界并发、目录级增量扫描、前端共享 observer/懒加载等；只有实测出现可感知瓶颈时才立项。
3. **数据安全边界**：真实库 `lib1` 仅只读浏览；破坏性测试继续用临时副本或假库 7/8/9，`TestPhotoLib` 只读使用（基线清单在 `backups\test-baseline-20261218\TestPhotoLib.sha256`）。
4. **发布剩余未做项**：CI、二进制 SHA256 校验等见 `docs/参考/不做清单与产品边界.md`，按需评估。
5. **格式化告警（可选）**：若 `scripts/check.sh` 全仓 Prettier 检查仍报历史文件告警，需要时统一 `npm run format` 后单独提交，不混入功能改动。

## 三、已确认的行为边界 / 阻塞

- 改动流程硬性：L0 文档/注释/纯样式可直接改；L1/L2 先方案评估 → 用户确认 → 新建分支 → 自验/验收 → 用户明确授权后才合并 `main` / push / 清理旧分支。
- 页面没有「重新扫描」按钮；`POST /api/scan` 是 `forceReprobe` 强制全量入口。
- 真实库（`PhotoLib/lib1` 等）与 `server/cache` 禁止写入型实验；性能验证只读或用临时库。
- `icloudpd` 下载参数以 `--set-exif-datetime` 为准，不启用 `--xmp-sidecar`；时区口径见 ADR-0001；主动写云端只有两条受控路径（视频迁移、照片墙/详情页同时删除云端），均须本机变更检测与人工确认。
- 认证会话仍全局唯一（icloudpd 8080 端口冲突），记录 `libraryId` 并只阻塞同库目标/给出他库提示；切库不停，删库精确释放。
- 后台长任务槽位（`TASK_CONCURRENCY`，由性能预设推导）满时只排队不拒绝；视口缩略图任务最高优先、自动 / 性能档默认不固定预留额度（扫描 / 后台缩略图与视口缩略图共享总计算预算池，自适应只调共享池；保守档共享池上限少 1 格）；预留动态交互保留能力供后续升级。
- 信息页「来源」只标目录归属：云朵图标 +「云端备份目录」（`icloud/`）或文件夹图标 +「本地导入目录」（`import/`）；不展示对齐检查快照、迁移历史、状态胶囊或路径 Tooltip。

## 四、本轮入口（先读什么）

| 想知道 | 读哪份 |
|---|---|
| AI/协作者最短入口 | 根 `AGENTS.md` |
| 文档总索引与有效性 | `docs/README.md` |
| 系统现状与架构 | `docs/架构/index.md`（5 篇）、`docs/参考/技术栈与运行环境.md` |
| 多库运行时与资源调度决策 | `docs/adr/0007-per-library-runtime-and-adaptive-resources.md`、`docs/adr/0010-elastic-qos-resource-scheduler.md` |
| 前端视觉规范与迁移记录 | `DESIGN.md`（§11）、`docs/架构/04-前端.md` |
| 视觉迁移历史与验收结果 | `docs/archive/` 下三份 2026-12-21 迁移计划 |
| 性能优化取舍与收口结果 | `docs/adr/0005-performance-tradeoffs.md`、`docs/archive/性能审查与优化方案-2026-12-17.md` |
| 用户操作说明 | `docs/使用指南.md`、根 `README.md` |
| 产品定位 / 不做边界 | `docs/产品定位.md`、`docs/参考/不做清单与产品边界.md` |
| 长期决策（0001~0010） | `docs/adr/README.md` |
| 配置 / API 速查 | `docs/参考/配置与环境变量.md`、`docs/参考/API.md` |
| 黑盒行为与踩坑实测 | `docs/参考/踩坑与实测.md` |
| 协作流程与用户偏好 | `docs/参考/协作约定与用户偏好.md` |
| 历史原文 / 过程文档 | `docs/archive/`（只读） |