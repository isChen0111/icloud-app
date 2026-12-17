# 项目上下文快照（状态卡）

> 状态：现行  
> 最后校验日期：2026-12-17  
> 对应代码范围/提交：本地 `main` `bd2c1bf`（当前工作分支 `docs/governance-stage2`，阶段 2 改动未提交、待验收）  
> 唯一事实源声明：本文件只记录**易变状态**（当前分支/未提交改动、进行中任务、下一步、阻塞、待确认点、本轮入口）；长期事实已迁至 `docs/adr/`、`docs/参考/`、`docs/架构/`。每次会话结束**覆盖重写**，不追加流水账。

## 一、当前状态

- 工作分支：`docs/governance-stage2`（基于本地 `main` `bd2c1bf`），文档治理阶段 2 已实施，**待用户验收后提交**；改动为文档归档/索引 + `scripts/check-docs.mjs`、根 `package.json`、`scripts/check.sh`、`server/.env.example` 注释与变量模板。
- 阶段 0/1 已提交到本地 `main`：`4fc86ae`（阶段 0）、`bd2c1bf`（阶段 1）。
- **远程同步待办**：`git push origin main` 多次因网络失败（`Failed to connect to github.com:443` / `Connection was reset`），`origin/main` 仍停在 `a185e9c`；本地 `main` 领先 2 个提交。推送成功后需删除已合并旧分支。
- 最近提交：
  - `bd2c1bf` docs: 落地文档治理阶段1（架构拆分/VitePress站/README瘦身）
  - `4fc86ae` docs: 落地文档治理阶段0（AGENTS/ADR/参考/CONTEXT状态卡）
  - `a185e9c` docs(scan): 更新扫描优化实施状态
  - `a466991` perf(scan): 扫描无变化不再二次刷新照片墙
  - `9c797ef` perf(scan): 收集阶段进度可见并改为单趟并发遍历
- 真实库状态：`meta.db v8` / `library.db v10`；真实库目录与 `server/cache` 禁止写入型测试与破坏性操作。
- 本地残留已合入 main 的旧分支待清理：`docs/governance-stage0`、`docs/governance-stage1`、`feat/data-root`、`feat/native-watcher`、`feat/scan-manifest-watcher`、`fix/switch-guard-cookie`（推送成功后按流程清理）。

## 二、进行中与下一步

**当前任务：文档治理阶段 2（本分支，待验收）**

- 新增 `scripts/check-docs.mjs` 与根脚本 `npm run docs:check`，并接入 `scripts/check.sh`：校验活文档相对链接与反引号文档引用、核心文档行数上限（README/AGENTS/CONTEXT/架构每篇）、环境变量在代码/配置参考/`.env.example` 三处一致、路由声明在 `docs/参考/API.md` 全覆盖。
- `server/.env.example`：修正旧 icloudpd 版本号注释为 `1.35.0`，补齐 `SCAN_MIN_INTERVAL_MS`、`IMPORT_SCAN_EVERY_FILES`、`IMPORT_SCAN_MIN_INTERVAL_MS`、`LOG_LEVEL` 模板说明。
- 归档 `git mv`（只读）：`docs/archive/架构设计文档.html`、`docs/archive/扫描机制重构设计-2026-12-17.md`、`docs/archive/日期解析调研与改进方案-2026-12-17.md`、`docs/archive/文档治理方案-2026-12-17.md`。
- 已更新 `AGENTS.md`、`docs/README.md`、`docs/架构/index.md`、`docs/架构/02-媒体处理.md`、ADR-0001/0002/0005、`docs/参考/踩坑与实测.md`、`docs/参考/配置与环境变量.md`、`docs/参考/API.md`、`docs/参考/协作约定与用户偏好.md`、`docs/参考/不做清单与产品边界.md`、`docs/性能审查与优化方案.md` 的引用/状态。
- 已校验：`node scripts/check-docs.mjs` 通过；`npm run docs:build` 通过（归档后架构文档站不受影响）；其余代码闸门见验收结果。

**后续待办（按优先级）**

1. 阶段 2 验收后提交合并；重试推送 `main` 到 origin 并清理 6 个已合并旧分支。
2. **性能审查阶段 A**（除已完成扫描收集优化/无变化刷新外）：缩略图缓存直出、同步/导入扫描降频、视频探测快路径；之后按基线做阶段 B/C。详见 `docs/性能审查与优化方案.md`。
3. 延后/不做项见 `docs/参考/不做清单与产品边界.md`，不要重复提。

## 三、已确认的行为边界 / 阻塞

- 改动流程硬性：先方案评估 → 用户确认 → 建分支改 → 测试+用户验收 → 用户明确说可提交才 commit/合并/推送/清理旧分支。当前阶段 2 改动等验收。
- 页面没有「重新扫描」按钮；`POST /api/scan` 是 `forceReprobe` 强制全量入口，不要用于普通验收。
- 真实库（`PhotoLib/lib1`、`PhotoLib/lib6` 等）与 `server/cache` 禁止写入型实验；性能验证只读或用临时库。
- `icloudpd` 下载参数以 `--set-exif-datetime` 为准，不启用 `--xmp-sidecar`；时区口径见 ADR-0001。
- 推送远程走 HTTPS `origin`，目前网络连 github.com:443 失败；恢复后再 push，不要假设已同步。
- 当前无待用户确认的阻塞决策；阶段 2 验收后进入性能优化或推送收尾。

## 四、本轮入口（先读什么）

| 想知道 | 读哪份 |
|---|---|
| AI/协作者最短入口 | 根 `AGENTS.md` |
| 文档总索引与有效性 | `docs/README.md` |
| 系统现状与架构 | `docs/架构/index.md`（5 篇）、`docs/参考/技术栈与运行环境.md` |
| 用户操作说明 | `docs/使用指南.md`、根 `README.md` |
| 产品定位 / 不做边界 | `docs/产品定位.md`、`docs/参考/不做清单与产品边界.md` |
| 长期决策 | `docs/adr/README.md`（0001~0006） |
| 配置 / API 速查 | `docs/参考/配置与环境变量.md`、`docs/参考/API.md`（`npm run docs:check` 校验） |
| 黑盒行为与踩坑实测 | `docs/参考/踩坑与实测.md` |
| 协作流程与用户偏好 | `docs/参考/协作约定与用户偏好.md` |
| 历史原文/过程文档 | `docs/archive/`（只读；含旧架构 HTML、扫描/日期设计、文档治理方案与治理前 CONTEXT） |
| 性能优化台账 | `docs/性能审查与优化方案.md` |