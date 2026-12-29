# AGENTS.md

> 本文件是给 AI / 协作者的最短入口：先读这里，再按任务读 1~2 份文档。文档索引见 `docs/README.md`，唯一事实源规则见 `docs/参考/协作约定与用户偏好.md`。

## 项目一句话

本地 iCloud 照片库：把 iCloud 装不下的照片和视频搬回自己的硬盘，并通过照片墙浏览。单机本地应用，Node 26 LTS + Fastify 5 + SQLite + Vue 3；完整定位见 `docs/产品定位.md`。

## 常用命令

- 后端开发：`cd server && npm run dev`（`tsx watch`，改代码会自动重启并可能触发真实库迁移）；生产运行：`cd server && npm run build` 后 `npm start`（运行 `server/dist/index.js`，不依赖 `tsx`；后续改代码需重新 build）
- 前端开发：`cd web && npm run dev`（5173，Vite 绑 IPv6）
- 后端校验：`cd server && npm run typecheck`、`npm test`
- 前端校验：`cd web && npm run build`（含 `vue-tsc`）、`npm test`
- 全量闸门：`bash scripts/check.sh`；Windows 用 `& "C:\Program Files\Git\bin\bash.exe" scripts/check.sh`
- 格式化：根目录 `npm run format` / `npm run format:check`（只覆盖代码，不含 `docs/` 与 `*.md`）
- 架构文档站：根目录 `npm run docs:dev`（本地预览）、`npm run docs:build`（构建到 `docs/架构/.vitepress/dist/`）、`npm run docs:check`（文档链接/配置/API 一致性校验）
- 绿色离线包：根目录 `npm run release`
- 管理员重置：`cd server && npm run admin:reset`（运行构建产物，需先 `npm run build`）
- 提交前按 `scripts/check.sh` 全绿（prettier → 文档校验 → 守卫 → 后端 typecheck/build/test → 前端 vue-tsc/vitest → 前端 build）；推送/PR 后 GitHub Actions 在 `windows-latest` 上自动运行同一闸门（`.github/workflows/ci.yml`，Node 26 LTS + npm 12.2.3）；项目统一运行时基线为 Node 26 LTS（`>=26.0.0`，见 ADR-0015），后端装依赖最低需 npm 11.19.1+（`allowScripts`，否则可能触发 `node-gyp`），统一基线 npm 12.2.3。

## 硬规则

1. **改动流程（按风险分级）**：
   - **术语口径**：
     - **“提交”** = 本地 `git commit`（功能/代码改动在功能分支上，保留分支，**不 push、不合并 `main`**；纯文档 L0 可在 `main` 本地提交但仍不自动 push）。开发过程中每个可工作的小步完成并通过相关测试/校验后即可本地提交，不必攒到验收后一次提交。
     - **“合并推送”** = 用户验收通过并明确授权后，才执行合并 `main` → `git push origin main` → 清理已合并旧分支。
     - AI 完成任务后停在分支（或本地提交），给出提交号、真实校验结果与验收清单，等待用户验收；不得自行合并、push 或清理分支。
   - **L0 轻量**（文档、注释、纯样式、文案，不改逻辑与数据）：不用先给方案与影响评估，直接改，跑相关检查；提交/合并/推送仍按上面的术语口径，需用户明确授权。
   - **L1 标准**（功能、Bug、性能、接口、前端交互等）：先给评估方案与影响 → 用户明确确认 → 从最新 `main` 新建分支改动；开发中在功能分支上按小步本地 commit（即“提交”，不 push、不合并 `main`）→ 测试 + 用户验收 → 用户明确说验收通过/可以合并推送后，再执行“合并推送”与分支清理。
   - **L2 高风险**（真实库数据/schema/迁移/权限/删除同步/发布等）：按 L1 流程执行，并额外提供备份/回滚/临时库验证方案，破坏性步骤分步确认。
   - 未经授权不合并 `main`、不 push、不清理分支。
2. **数据安全**：真实照片库与数据根 `cache/`（默认 `data/cache/`）禁止一切写入型实验/扫描/清理；schema 改动前先停后端并备份；测试用临时库。不得基于真实库数据跑破坏性命令。**真实库 schema 只跟随已合并 `main`**：不要让未合并或已放弃的迁移分支连接真实库（开发服务自动迁移会把真实库提升到 `main` 不支持的版本）；schema 迁移先在临时库验证。
3. **删除入口**：删资产行只能经 `deleteAssetById`（`server/src/scanner/reconcile.ts`），禁止裸写 `DELETE FROM assets`（会被守卫拦截）。
4. **数据库迁移**：已落账的历史迁移体与账本版本不改；发布前可把旧迁移链折叠为最新基线快照（全新库与兼容旧库都经基线收敛到同一 schema，低于最低兼容版本或无账本旧库拒绝启动），基线之后的新迁移按版本号连续追加；原历史迁移链只留作测试夹具。当前最低兼容版本与基线见 `docs/adr/0016-database-migration-baseline-folding.md`；`SCHEMA_SQL` 仅是 v1 历史基线，不再参与正式启动。
5. **正确性底线**：日期口径、实况配对规则、删除对账保守性、云端对齐前对账与迁移后定向校验都不得为性能或方便移除。
6. **验证不可省**：`vue-tsc` 不解析模板表达式，必须跑 `npm run build`；后端/前端测试与 Prettier 都要过。
7. **文档一事一家**：同一事实只写一处，其余只链接；不写死测试数量/资产数/默认值；易变状态只写 `CONTEXT`，历史只进 `docs/archive/`（只读不改；已过期且有效结论已入活文档的归档按 `docs/README.md` 归档约定清理）。

## 文档地图（先按任务找 SSOT）

| 要做的事 | 先读 | 唯一事实源 / 备注 |
|---|---|---|
| 了解现在系统怎么工作 | `docs/架构/index.md`（5 篇架构文档） | 架构原理唯一事实源（旧单页架构 HTML 已清理，历史版本见 git 历史） |
| 新手/用户怎么操作 | `docs/使用指南.md`、根 `README.md` | README 只保留快速开始与文档地图 |
| 判断功能要不要做 | `docs/产品定位.md`、`docs/参考/不做清单与产品边界.md` | 定位问答; 已拍板不做项不再重复讨论 |
| 改扫描/监听/进度/刷新 | `docs/架构/01-后端与数据.md`、`docs/adr/0002-*`、`docs/参考/踩坑与实测.md` | 历史设计记录见 `docs/archive/扫描机制重构设计-2026-12-17.md` |
| 改日期/导入/上传 | `docs/架构/02-媒体处理.md`、`docs/adr/0001-*` | 历史调研见 `docs/archive/日期解析调研与改进方案-2026-12-17.md` |
| 改云端对齐/迁移/删除 | `docs/adr/0003-*`、相关 archived 方案 | 删除安全边界 |
| 改权限/会话/库 | `docs/架构/03-同步与多云.md`、`docs/adr/0004-*` | 权限边界 |
| 做性能优化 | `docs/架构/01-后端与数据.md`、`02-媒体处理.md`、`04-前端.md`、`docs/adr/0005-*`、`docs/adr/0007-*`、`docs/adr/0010-*` | 先测量后优化；现行调度口径以 ADR-0010 弹性 QoS 为准；性能审查底稿已归档 `docs/archive/性能审查与优化方案-2026-12-17.md`，低优先级项仅在有实测瓶颈时立项 |
| 查环境/命令/数据根/离线包 | `docs/参考/技术栈与运行环境.md`、`docs/adr/0006-*` | 运行环境与打包 |
| 升级 icloudpd / ffmpeg 固定版本 | `docs/参考/第三方二进制升级流程.md` | 脚本、校验值、备用镜像、文档与真实冒烟逐项核对 |
| 查环境变量 / HTTP API | `docs/参考/配置与环境变量.md`、`docs/参考/API.md` | 由 `npm run docs:check` 校验；默认值/路由以代码为准 |
| 接手当前任务/看下一步 | `docs/CONTEXT-项目上下文快照.md` | 唯一允许写「进行中状态」的地方 |
| 查历史来龙去脉 | `docs/README.md` 索引、`docs/archive/` | archive 只读不改原文；过期归档按 `docs/README.md` 约定清理，原文件见 git 历史 |
| 改页面/组件视觉、抽公共样式 | `DESIGN.md`、`docs/架构/04-前端.md` | 前端视觉与组件规范唯一事实源；样板页 `web/src/components/settings/PerformanceTab.vue` |

## 禁区

- 不要修改 `docs/archive/` 下文件（清理过期归档按 `docs/README.md` 归档约定执行）；不要改写 `icloud/` 原文件（同步不传 `--set-exif-datetime`，也不做项目收尾补写；目前只允许导入链路按规则补写 `import/`）。
- 不要默认开启 `--xmp-sidecar`；不要给 icloudpd 加 `--delete-list` 等写云端参数（仅限两条受控路径：视频迁移 `icloudpd/cloudDelete.ts` 与照片墙/详情页删云端 `assets/cloudRemoval.ts`，均经 `icloudpd/{deleteList,deleteArgs}.ts` 适配）。
- 不要把轮询改成 WebSocket/SSE、不要加内存全量资产缓存、不要调 `synchronous=OFF`、不要移除对账/校验换速度。
- 不要把 `POST /api/scan` 当作普通验收手段（它会强制全量重探）。