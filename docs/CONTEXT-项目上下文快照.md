# 项目上下文快照（状态卡）

> 状态：现行  
> 最后校验日期：2026-12-22  
> 对应代码范围/提交：`main` `736b1eb`（CI 工作流落地并首次云端跑绿；含绿色包首启目录选择与数据根迁移清理）  
> 唯一事实源声明：本文件只记录**易变状态**（当前分支/未提交改动、进行中任务、下一步、阻塞、待确认点、本轮入口）；长期事实已迁至 `docs/adr/`、`docs/参考/`、`docs/架构/`。每次会话结束**覆盖重写**，不追加流水账。

## 一、当前状态

- 当前分支：`main`，无进行中的功能分支；CI 已合并并首次云端跑绿（`8bef4c0` 实现、`94ce567` 合并、`736b1eb` 收口）：`.github/workflows/ci.yml` 在 `windows-latest`、Node 22 上安装依赖（缓存 `server/vendor` 二进制）、将 runner 切到 `China Standard Time` 后执行 `bash scripts/check.sh`；`scripts/check.sh` 已补后端 `npm run build` 并更新注释。为适配干净 Windows runner 补了三处兼容：`server/package-lock.json` 的 `better-sqlite3` 条目保留 `"gypfile": false`（避免触发 `node-gyp` 找 Visual Studio）、`server/scripts/install-ffmpeg-full.ps1` 改用 .NET `ZipFile` 两参数解压（GitHub runner 上 `Expand-Archive` 会报 `ExtractToDirectory` 重载错误）、CI 固定系统时区为 `China Standard Time`（日期迁移测试按 +08:00 断言跨月边界）。最新远程运行 run `50874496112` 全绿；本地闸门全绿（后端 692 项：689 通过 / 3 skip / 0 失败；前端 161 通过）。
- 之前完成：绿色包首次启动改为控制台菜单（`↑/↓` 选择，默认 `<程序根>\data`，选「指定目录...」后再弹简体中文文件夹窗口）；默认位置在 `data-dir.txt` 写相对路径 `data`，指定目录写 `<所选目录>\data`（所选目录本身叫 `data` 或已有 `PhotoLib`/`cache` 时直接沿用）；同步 `README.md`、`docs/参考/配置与环境变量.md`、`docs/参考/技术栈与运行环境.md`、`docs/绿色离线包使用说明.md`，重新生成绿色包 `release\iCloudPhoto-v0.1.0-win-x64.zip`。旧 `%LOCALAPPDATA%\iCloudPhoto` 预选路径已废弃。
- 用户明确暂不做：源码模式 `start:log` / `dev:log`（当前源码运行仍只输出终端，文件日志由绿色包 `run-server.ps1` 写 `<数据根>/logs/server.log`）。
- 之前已完成并验收：默认数据根统一为 `<项目根>/data/{PhotoLib,cache,logs}`（ADR-0011）；真实数据已迁移（4 个库 id 1/7/8/9）至 `data/PhotoLib/` + `data/cache/`，页面验收正常；迁移临时备份已清理，每日自动备份 `_bak/meta/` 保留；一次性迁移 CLI/守卫已按 ADR-0012 移除。
- `origin/main` 当前为 `736b1eb`，与本地同步；本快照更新提交后再推送一次，远端 CI 会继续自动跑同一闸门。
- 多库独立运行时 + 弹性 QoS 资源调度 + 机器级性能预设、三批前端视觉统一、架构级性能优化均已落地并曾推送；细节见 ADR-0007、ADR-0010 与 `docs/参考/配置与环境变量.md`。
- 真实库状态：4 个库——id 1「我的相册」（真实数据，禁测试写入）、id 7「测试照片库」、id 8「相册」、id 9「w d」（后三个均为来自 `TestPhotoLib` 的假数据）。数据根已统一为 `data/`（照片 `data/PhotoLib/`，缓存与数据库 `data/cache/`，日志兜底目录 `data/logs/`）；当前代码 schema 基线 `meta.db v11` / `library.db v10`。

## 二、下一步

**当前无进行中任务；后续按需推进：**

1. **业务与技术能力分层重构（暂不实施）**：把扫描对账、日期解析兜底、媒体转码/缩略图、目录监听、硬件资源调度等技术能力与业务编排分层，详见 `docs/设计/业务与技术能力分层-待办.md`；动手前另出方案与影响评估。
2. **性能低优先级项（不主动推进）**：SQLite PRAGMA/语句缓存、`/api/stats` 压缩/拆分、导入有界并发、目录级增量扫描、前端共享 observer/懒加载等；只有实测出现可感知瓶颈时才立项。
3. **数据安全边界**：真实库 `lib1` 仅只读浏览；破坏性测试继续用临时副本或假库 7/8/9，`TestPhotoLib` 只读使用（基线清单在 `backups\test-baseline-20261218\TestPhotoLib.sha256`）。
4. **发布剩余未做项**：二进制 SHA256 校验等见 `docs/参考/不做清单与产品边界.md`，按需评估；`release/` 下的旧暂存目录与 `.cache` 可按需清理，下次打包自动重建/重下。

## 三、已确认的行为边界 / 阻塞

- 改动流程硬性：L0 文档/注释/纯样式可直接改；L1/L2 先方案评估 → 用户确认 → 新建分支 → 自验/验收 → 用户明确授权后才合并 `main` / push / 清理旧分支。
- 页面没有「重新扫描」按钮；`POST /api/scan` 是 `forceReprobe` 强制全量入口。
- 真实库目录与数据根 `cache/`（当前 `data/cache/`）禁止写入型实验；性能验证只读或用临时库。旧布局迁移工具已移除（ADR-0012），当前数据根固定为 `data/` 或 `data-dir.txt` 指定目录；绿色包首启默认写相对 `data`，指定目录追加 `data`。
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
| 数据根与迁移决策 | `docs/adr/0006-data-root-and-portable-release.md`、`docs/adr/0011-unified-default-data-root.md`、`docs/adr/0012-remove-data-root-migration-tooling.md` |
| 多库运行时与资源调度决策 | `docs/adr/0007-per-library-runtime-and-adaptive-resources.md`、`docs/adr/0010-elastic-qos-resource-scheduler.md` |
| 前端视觉规范与迁移记录 | `DESIGN.md`（§11）、`docs/架构/04-前端.md` |
| 视觉迁移历史与验收结果 | `docs/archive/` 下三份 2026-12-21 迁移计划 |
| 性能优化取舍与收口结果 | `docs/adr/0005-performance-tradeoffs.md`、`docs/archive/性能审查与优化方案-2026-12-17.md` |
| 用户操作说明 | `docs/使用指南.md`、`docs/绿色离线包使用说明.md`、根 `README.md` |
| 产品定位 / 不做边界 | `docs/产品定位.md`、`docs/参考/不做清单与产品边界.md` |
| 长期决策（0001~0012） | `docs/adr/README.md` |
| 配置 / API 速查 | `docs/参考/配置与环境变量.md`、`docs/参考/API.md` |
| 黑盒行为与踩坑实测 | `docs/参考/踩坑与实测.md` |
| 协作流程与用户偏好 | `docs/参考/协作约定与用户偏好.md` |
| 历史原文 / 过程文档 | `docs/archive/`（只读） |