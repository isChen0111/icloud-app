# 项目上下文快照（状态卡）

> 状态：现行  
> 最后校验日期：2026-12-21  
> 对应代码范围/提交：`main` `8b0fbc4`（已合并 Prettier 全仓格式化 `cbd98b0` 与后端构建启动规范化 `8b0fbc4`）  
> 唯一事实源声明：本文件只记录**易变状态**（当前分支/未提交改动、进行中任务、下一步、阻塞、待确认点、本轮入口）；长期事实已迁至 `docs/adr/`、`docs/参考/`、`docs/架构/`。每次会话结束**覆盖重写**，不追加流水账。

## 一、当前状态

- 当前分支：`refactor/unify-default-data-root`（基于 `main` `8b0fbc4`），本轮改动已本地提交，**等待用户验收**；未合并 `main`、未 push、未清理分支。
- 本次待验收：统一默认数据根为 `<项目根>/data/{PhotoLib,cache,logs}`，与显式 `data-dir.txt` 数据根及绿色包日志目录结构一致；新增旧布局（项目根 `PhotoLib/` + `server/cache/`）启动守卫与一次性迁移 CLI `migrate:data-root`（`--dry-run` / `--yes`），同步测试与文档（ADR-0011）。
- **真实数据尚未迁移**：旧布局 `PhotoLib/` 与 `server/cache/` 原样保留；验收通过后停后端，在 `server` 下 `npm run build`，先 `npm run migrate:data-root -- --dry-run` 核对，再 `--yes` 执行，页面验证通过前保留 `cache/_bak/data-root-migration-*` 备份。当前开发服务已停，仓库内无测试生成的 `data/`。
- 最近已合并并留在本地 `main`：`cbd98b0` Prettier 全仓格式化（原分支 `chore/prettier-format`）、`8b0fbc4` 后端生产启动改为运行构建产物（原分支 `chore/standardize-backend-build`），两个旧分支均已删除。
- 本地 `main` 领先 `origin/main`（仍在 `a07bf79`），尚未 push：包括 `48ab66a`、`2893749`、`7a2fa7d`、`295e548`、`cbd98b0`、`8b0fbc4` 等提交。
- 多库独立运行时 + 弹性 QoS 资源调度 + 机器级性能预设、三批前端视觉统一、架构级性能优化均已落地并曾推送；细节见 ADR-0007、ADR-0010 与 `docs/参考/配置与环境变量.md`。
- 真实库状态：4 个库——id 1「我的相册」（真实数据，禁测试写入）、id 7「测试照片库」、id 8「相册」、id 9「w d」（后三个均为来自 `TestPhotoLib` 的假数据）。旧布局数据根 `cache/` 为 `server/cache/`，迁移后为 `data/cache/`；当前代码 schema 基线 `meta.db v11` / `library.db v10`。

## 二、进行中与下一步

**进行中：`refactor/unify-default-data-root` 等待用户验收；验收后按确认结果执行真实数据迁移。**

后续待办（按优先级）：

1. **真实数据根迁移**：停后端 → `cd server && npm run build` → `npm run migrate:data-root -- --dry-run` 核对路径映射 → `--yes` 执行 → 启动验证照片墙、详情页、绿色包日志位置，确认前保留 `_bak` 备份。
2. **CI 与校验脚本**：给 `scripts/check.sh` 补后端 `npm run build`，更新其中过时的“为什么不用 GitHub Actions”与阶段 5-3 格式化注释；新增 `.github/workflows/ci.yml`（`windows-latest`、Node 22、缓存 `server/vendor`、执行 `bash scripts/check.sh`）。
3. **业务与技术能力分层重构（暂不实施）**：把扫描对账、日期解析兜底、媒体转码/缩略图、目录监听、硬件资源调度等技术能力与业务编排分层，详见 `docs/设计/业务与技术能力分层-待办.md`；动手前另出方案与影响评估。
4. **性能低优先级项（不主动推进）**：SQLite PRAGMA/语句缓存、`/api/stats` 压缩/拆分、导入有界并发、目录级增量扫描、前端共享 observer/懒加载等；只有实测出现可感知瓶颈时才立项。
5. **数据安全边界**：真实库 `lib1` 仅只读浏览；破坏性测试继续用临时副本或假库 7/8/9，`TestPhotoLib` 只读使用（基线清单在 `backups\test-baseline-20261218\TestPhotoLib.sha256`）。
6. **发布剩余未做项**：二进制 SHA256 校验等见 `docs/参考/不做清单与产品边界.md`，按需评估。

## 三、已确认的行为边界 / 阻塞

- 改动流程硬性：L0 文档/注释/纯样式可直接改；L1/L2 先方案评估 → 用户确认 → 新建分支 → 自验/验收 → 用户明确授权后才合并 `main` / push / 清理旧分支。
- 页面没有「重新扫描」按钮；`POST /api/scan` 是 `forceReprobe` 强制全量入口。
- 真实库目录与数据根 `cache/`（默认 `data/cache/`，旧布局 `server/cache/`）禁止写入型实验；性能验证只读或用临时库。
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
| 数据根与迁移决策 | `docs/adr/0006-data-root-and-portable-release.md`、`docs/adr/0011-unified-default-data-root.md` |
| 多库运行时与资源调度决策 | `docs/adr/0007-per-library-runtime-and-adaptive-resources.md`、`docs/adr/0010-elastic-qos-resource-scheduler.md` |
| 前端视觉规范与迁移记录 | `DESIGN.md`（§11）、`docs/架构/04-前端.md` |
| 视觉迁移历史与验收结果 | `docs/archive/` 下三份 2026-12-21 迁移计划 |
| 性能优化取舍与收口结果 | `docs/adr/0005-performance-tradeoffs.md`、`docs/archive/性能审查与优化方案-2026-12-17.md` |
| 用户操作说明 | `docs/使用指南.md`、根 `README.md` |
| 产品定位 / 不做边界 | `docs/产品定位.md`、`docs/参考/不做清单与产品边界.md` |
| 长期决策（0001~0011） | `docs/adr/README.md` |
| 配置 / API 速查 | `docs/参考/配置与环境变量.md`、`docs/参考/API.md` |
| 黑盒行为与踩坑实测 | `docs/参考/踩坑与实测.md` |
| 协作流程与用户偏好 | `docs/参考/协作约定与用户偏好.md` |
| 历史原文 / 过程文档 | `docs/archive/`（只读） |