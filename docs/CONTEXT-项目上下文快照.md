# 项目上下文快照（状态卡）

> 状态：现行  
> 最后校验日期：2026-12-17  
> 对应代码范围/提交：本地 `main` `bd2c1bf`（当前分支 `docs/workflow-local-commits`，阶段 2 与规则更新均为本地提交，待验收）  
> 唯一事实源声明：本文件只记录**易变状态**（当前分支/未提交改动、进行中任务、下一步、阻塞、待确认点、本轮入口）；长期事实已迁至 `docs/adr/`、`docs/参考/`、`docs/架构/`。每次会话结束**覆盖重写**，不追加流水账。

## 一、当前状态

- 工作分支：`docs/workflow-local-commits`（基于 `docs/governance-stage2` 的本地提交 `622165d`），在阶段 2 之上补充「功能分支小步本地 commit、验收后再合并 main」的协作规则，**待验收**；尚未 push、未合并 `main`。
- 文档治理阶段 2 已作为本地提交 `622165d` 留在分支 `docs/governance-stage2`：新增 `scripts/check-docs.mjs` 与 `npm run docs:check` 并接入 `scripts/check.sh`；归档 4 份完成文档；更新配置/API/架构/ADR 索引引用。
- 本地 `main` 在 `bd2c1bf`（阶段 0 `4fc86ae` + 阶段 1 `bd2c1bf`）；`git push origin main` 因网络失败，`origin/main` 仍停在 `a185e9c`。
- 真实库状态：`meta.db v8` / `library.db v10`；真实库目录与 `server/cache` 禁止写入型测试与破坏性操作。
- 待清理旧分支（合并并推送成功后）：`docs/governance-stage0`、`docs/governance-stage1`、`docs/governance-stage2`、`docs/workflow-local-commits`、`feat/data-root`、`feat/native-watcher`、`feat/scan-manifest-watcher`、`fix/switch-guard-cookie`。

## 二、进行中与下一步

**当前任务：验收阶段 2 与 Git 协作规则更新（两个本地分支）**

- `docs/governance-stage2`（`622165d`）：文档治理阶段 2 完成，待验收。
- `docs/workflow-local-commits`（当前分支）：`AGENTS.md`、`docs/参考/协作约定与用户偏好.md`、本状态卡已改为「开发中在功能分支小步本地 commit（不 push、不合并 main）；用户验收通过、明确说可提交后再合并 main / push / 清理分支」。
- 已验证：`npm run docs:check` 通过（活动文档 26 篇、环境变量 16 个、路由 64 条）；`npm run docs:build` 通过；完整 `scripts/check.sh` 除既有 Prettier 基线问题外其余全绿（后端 631 通过/3 跳过，前端 147 通过）。

**后续待办（按优先级）**

1. 用户验收通过后：先合并 `docs/governance-stage2` 到 `main`，再合并 `docs/workflow-local-commits`；重试 `git push origin main`；清理已合并旧分支。
2. **性能审查阶段 A**（除已完成扫描收集优化/无变化刷新外）：缩略图缓存直出、同步/导入扫描降频、视频探测快路径；之后按基线做阶段 B/C。详见 `docs/性能审查与优化方案.md`。
3. 延后/不做项见 `docs/参考/不做清单与产品边界.md`，不要重复提。

## 三、已确认的行为边界 / 阻塞

- 改动流程硬性：先方案评估 → 用户确认 → 新分支；开发中可在功能分支做小步本地 commit（不 push、不合并 `main`）→ 测试 + 用户验收 → 用户明确说验收通过、可以提交后才合并 `main` / 推送 / 清理旧分支。未经授权不 push、不合并 `main`。
- 页面没有「重新扫描」按钮；`POST /api/scan` 是 `forceReprobe` 强制全量入口，不要用于普通验收。
- 真实库（`PhotoLib/lib1`、`PhotoLib/lib6` 等）与 `server/cache` 禁止写入型实验；性能验证只读或用临时库。
- `icloudpd` 下载参数以 `--set-exif-datetime` 为准，不启用 `--xmp-sidecar`；时区口径见 ADR-0001。
- 推送远程走 HTTPS `origin`，目前网络连 github.com:443 失败；恢复后再 push，不要假设已同步。
- 当前无待用户确认的阻塞决策；下一步等阶段 2 + 规则更新验收。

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