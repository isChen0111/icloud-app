# 项目上下文快照（状态卡）

> 状态：现行  
> 最后校验日期：2026-12-22  
> 对应代码范围/提交：`main` `43acd38` + 分支 `chore/install-reliability`（安装链路收口，待验收合并）  
> 唯一事实源声明：本文件只记录**易变状态**（当前分支/未提交改动、进行中任务、下一步、阻塞、待确认点、本轮入口）；长期事实已迁至 `docs/adr/`、`docs/参考/`、`docs/架构/`。每次会话结束**覆盖重写**，不追加流水账。

## 一、当前状态

- 当前分支：`chore/install-reliability`（从 `main` `43acd38` 切出，未合并、未 push），本轮完成“安装链路可复现性”两项：
  1. **npm 12.2.3 + `allowScripts`**：`server/package.json` 增加 `"allowScripts": { "better-sqlite3": false }`；用 npm 12.2.3 重建 `server/package-lock.json`（移除手工维护的 `gypfile: false`）；`.github/workflows/ci.yml` 在 setup-node 后固定安装 npm 12.2.3；`README.md`、`AGENTS.md`、技术栈文档已同步。本机全局 npm 仍为 10.9.8，验证通过 `npx npm@12.2.3` 执行；正式本地安装前需先 `npm install -g npm@12.2.3`。
  2. **FFmpeg 固定官方源**：`server/scripts/install-ffmpeg-full.ps1` 默认固定到 BtbN `autobuild-2026-12-21-12-44` 的 `ffmpeg-N-130505-g065ec55e1d-win64-lgpl-shared.zip`（SHA256 `822ea469593ef11b9c59770042b9663d1612e921cf5364190553648175e5cebc`）；下载顺序为 `FFMPEG_FULL_URL` > BtbN 官方 Release > `gh-proxy.com` > `gh-proxy.org`，下载后强制校验 SHA256，不通过则删包换源；本机 `server/vendor/` 已刷新到该快照；`README.md`、`THIRD-PARTY-NOTICES.md`、`docs/参考/配置与环境变量.md`、技术栈文档、`docs/参考/不做清单与产品边界.md` 已同步。
- 本地验证：`bash scripts/check.sh` 全绿（格式、文档、守卫、后端 typecheck/build/test、前端 typecheck/test/build）；npm 12.2.3 下 `server` 的 `npm ci` 成功，`better-sqlite3` 加载内置预编译（SQLite 3.53.4）且不生成 `build/`；安装脚本在临时目录分别验证了 BtbN 官方直连与 `FFMPEG_FULL_URL` 走代理两种完整下载（SHA256 通过、解压出 ffmpeg/ffprobe）；用新快照跑完整后端测试通过；`npm run release` 重新出包成功（`release/iCloudPhoto-v0.1.0-win-x64.zip`，约 174.6 MB），包内 ffmpeg 为新快照、better-sqlite3 可加载。
- 已合并到 `main` 的前序状态：CI 在 `windows-latest` 上执行 `scripts/check.sh`（含 `tzutil` 时区步骤）；绿色包首启菜单（默认 `<程序根>\data`，选「指定目录...」后写 `<所选目录>\data`）；默认数据根统一为 `<项目根>/data/{PhotoLib,cache,logs}`（ADR-0011、ADR-0012，一次性迁移工具已移除）。
- 用户明确暂不做：源码模式 `start:log` / `dev:log`（源码运行仍只输出终端；绿色包启动器写 `<数据根>/logs/server.log`）。
- 真实库状态：4 个库——id 1「我的相册」（真实数据，禁测试写入）、id 7「测试照片库」、id 8「相册」、id 9「w d」（后三个为假数据）；数据根已统一为 `data/`；当前代码 schema 基线 `meta.db v11` / `library.db v10`。

## 二、下一步

1. 等待用户验收当前分支；验收通过后合并 `main`、推送远程并观察 CI（重点确认 `Pin npm 12.2.3` 与干净 Windows runner 上的 `server` `npm ci` 通过），随后清理已合并分支。
2. 剩余发布项按需：icloudpd exe 文件级 SHA256 固定校验、发布 zip 校验和；`release/.cache` 与 `release/stage` 可在需要时清理，下次打包会自动重建/重下。
3. 暂不主动推进：业务与技术能力分层重构（`docs/设计/业务与技术能力分层-待办.md`，另出方案再动）；性能低优先级项（SQLite PRAGMA、`/api/stats` 压缩/拆分、共享 observer 等，仅实测出现可感知瓶颈才立项）。

## 三、已确认的行为边界 / 阻塞

- 改动流程硬性：L0 文档/注释/纯样式可直接改；L1/L2 先方案评估 → 用户确认 → 新建分支 → 自验/用户验收 → 用户明确授权后才合并 `main` / push / 清理旧分支。
- 数据安全：真实库 `lib1` 仅只读浏览；破坏性测试只用临时库或假库 7/8/9，`TestPhotoLib` 只读使用；真实库目录与当前数据根 `cache/` 禁止写入型实验。
- `icloudpd` 下载参数以 `--set-exif-datetime` 为准，不启用 `--xmp-sidecar`；时区口径见 ADR-0001；主动写云端只有两条受控路径（视频迁移、照片墙/详情页同时删除云端），均须本机变更检测与人工确认。
- 认证会话仍全局唯一（icloudpd 8080 端口冲突），记录 `libraryId` 并只阻塞同库目标/给出他库提示；切库不停，删库精确释放。
- 后台长任务槽位满时只排队不拒绝；视口缩略图任务最高优先；扫描 / 后台缩略图与视口缩略图共享弹性池（ADR-0010）。
- 页面没有「重新扫描」按钮；`POST /api/scan` 是 `forceReprobe` 强制全量入口。

## 四、本轮入口（先读什么）

| 想知道 | 读哪份 |
|---|---|
| AI/协作者最短入口 | 根 `AGENTS.md` |
| 文档总索引与有效性 | `docs/README.md` |
| 系统现状与架构 | `docs/架构/index.md`（5 篇）、`docs/参考/技术栈与运行环境.md` |
| 数据根与发布决策 | `docs/adr/0006-data-root-and-portable-release.md`、`docs/adr/0011-unified-default-data-root.md`、`docs/adr/0012-remove-data-root-migration-tooling.md` |
| 多库运行时与资源调度 | `docs/adr/0007-per-library-runtime-and-adaptive-resources.md`、`docs/adr/0010-elastic-qos-resource-scheduler.md` |
| 前端视觉规范 | `DESIGN.md`、`docs/架构/04-前端.md` |
| 用户操作说明 | `docs/使用指南.md`、`docs/绿色离线包使用说明.md`、根 `README.md` |
| 产品定位 / 不做边界 | `docs/产品定位.md`、`docs/参考/不做清单与产品边界.md` |
| 配置 / API 速查 | `docs/参考/配置与环境变量.md`、`docs/参考/API.md` |
| 黑盒行为与踩坑实测 | `docs/参考/踩坑与实测.md` |
| 协作流程与用户偏好 | `docs/参考/协作约定与用户偏好.md` |
| 历史原文 / 过程文档 | `docs/archive/`（只读） |