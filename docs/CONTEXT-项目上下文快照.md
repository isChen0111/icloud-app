# 项目上下文快照（状态卡）

> 状态：现行  
> 最后校验日期：2026-12-17  
> 对应代码范围/提交：本地 main `4fc86ae`（当前工作分支 `docs/governance-stage1`，阶段 1 改动未提交）  
> 唯一事实源声明：本文件只记录**易变状态**（当前分支/未提交改动、进行中任务、下一步、阻塞、待确认点、本轮入口）；长期事实已迁至 `docs/adr/`、`docs/参考/`、`docs/架构/`。每次会话结束**覆盖重写**，不追加流水账。

## 一、当前状态

- 工作分支：`docs/governance-stage1`（基于本地 `main` 的 `4fc86ae`），正在落地文档治理阶段 1，改动为文档 + 根 VitePress 文档站配置/依赖，**待用户验收后提交**。
- 阶段 0 已提交到本地 `main`：`4fc86ae docs: 落地文档治理阶段0（AGENTS/ADR/参考/CONTEXT状态卡）`。
- **远程同步待办**：`git push origin main` 多次因网络失败（`Failed to connect to github.com:443` / `Connection was reset`），`origin/main` 仍停在 `a185e9c`；本地 `main` 领先 1 个提交（阶段 1 合并后会更多）。推送成功后需删除已合并的 `docs/governance-stage0` 旧分支。
- 最近提交：
  - `4fc86ae` docs: 落地文档治理阶段0（AGENTS/ADR/参考/CONTEXT状态卡）
  - `a185e9c` docs(scan): 更新扫描优化实施状态
  - `a466991` perf(scan): 扫描无变化不再二次刷新照片墙
  - `9c797ef` perf(scan): 收集阶段进度可见并改为单趟并发遍历
  - `387f7ce` refactor(date): 收尾日期模型并移除 date_taken 兼容列与回填工具
- 真实库状态：`meta.db v8` / `library.db v10`；真实库目录禁止写入型测试与破坏性操作。
- 本地残留已合入 main 的旧分支待清理：`docs/governance-stage0`、`feat/data-root`、`feat/native-watcher`、`feat/scan-manifest-watcher`、`fix/switch-guard-cookie`（推送成功后按流程清理）。

## 二、进行中与下一步

**当前任务：文档治理阶段 1（本分支，待验收）**

- `docs/架构/` 五篇 Markdown 取代旧 HTML 架构文档：`index.md` 总览、`01-后端与数据.md`、`02-媒体处理.md`、`03-同步与多云.md`、`04-前端.md`（每篇 ≤300 行；不抄 DDL/API/环境变量清单）。
- 安装 VitePress 1.6.4（根 devDependency），配置 `docs/架构/.vitepress/config.mts` 与 `npm run docs:dev|build|preview`；构建输出忽略在 `.gitignore`；旧 `docs/架构设计文档.html` 保留待验收后归档。
- 根 `README.md` 瘦身到 102 行（快速开始 + 文档地图），详细操作迁到 `docs/使用指南.md`，环境变量/API 速查迁到 `docs/参考/配置与环境变量.md`、`docs/参考/API.md`。
- 同步更新 `AGENTS.md`、`docs/README.md`、`docs/参考/技术栈与运行环境.md`、`docs/文档治理方案.md`。

**后续待办（按优先级）**

1. 阶段 1 验收后提交合并；重试推送 `main` 到 origin 并清理旧分支。
2. **文档治理阶段 2**：配置/API 参考自动化生成或校验（含修正 `.env.example` 旧版本注释）、链接检查接脚本、验收后设计文档移入 `archive/`（`架构设计文档.html`、`扫描机制重构设计.md`、`日期解析调研与改进方案.md`）。
3. **性能审查阶段 A**（除已完成扫描收集优化/无变化刷新外）：缩略图缓存直出、同步/导入扫描降频、视频探测快路径；之后按基线做阶段 B/C。详见 `docs/性能审查与优化方案.md`。
4. 延后/不做项见 `docs/参考/不做清单与产品边界.md`，不要重复提。

## 三、已确认的行为边界 / 阻塞

- 改动流程硬性：先方案评估 → 用户确认 → 建分支改 → 测试+用户验收 → 用户明确说可提交才 commit/合并/推送/清理旧分支。当前阶段 1 改动等验收。
- 页面没有「重新扫描」按钮；`POST /api/scan` 是 `forceReprobe` 强制全量入口，不要用于普通验收。
- 真实库（`PhotoLib/lib1`、`PhotoLib/lib6` 等）与 `server/cache` 禁止写入型实验；性能验证只读或用临时库。
- `icloudpd` 下载参数以 `--set-exif-datetime` 为准，不启用 `--xmp-sidecar`；时区口径见 ADR-0001。
- 推送远程走 HTTPS `origin`，目前网络连 github.com:443 失败；恢复后再 push，不要假设已同步。
- 当前无待用户确认的阻塞决策；阶段 2 是否开工等阶段 1 验收后单独确认。

## 四、本轮入口（先读什么）

| 想知道 | 读哪份 |
|---|---|
| AI/协作者最短入口 | 根 `AGENTS.md` |
| 文档总索引与有效性 | `docs/README.md` |
| 系统现状与架构 | `docs/架构/index.md`（5 篇）、`docs/参考/技术栈与运行环境.md` |
| 用户操作说明 | `docs/使用指南.md`、根 `README.md` |
| 产品定位 / 不做边界 | `docs/产品定位.md`、`docs/参考/不做清单与产品边界.md` |
| 长期决策 | `docs/adr/README.md`（0001~0006） |
| 配置 / API 速查 | `docs/参考/配置与环境变量.md`、`docs/参考/API.md` |
| 黑盒行为与踩坑实测 | `docs/参考/踩坑与实测.md` |
| 协作流程与用户偏好 | `docs/参考/协作约定与用户偏好.md` |
| 历史原文/过程文档 | `docs/archive/`（只读；含治理前 CONTEXT 快照） |
| 扫描/日期/性能设计记录 | `docs/扫描机制重构设计.md`、`docs/日期解析调研与改进方案.md`、`docs/性能审查与优化方案.md`（阶段 2 归档） |