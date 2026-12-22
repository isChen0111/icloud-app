# 项目上下文快照（状态卡）

> 状态：现行  
> 最后校验日期：2026-12-22  
> 对应代码范围/提交：`main` `43acd38` + 分支 `chore/install-reliability`（安装链路收口，四个本地提交 + 工作区改动待验收合并）  
> 唯一事实源声明：本文件只记录**易变状态**（当前分支/未提交改动、进行中任务、下一步、阻塞、待确认点、本轮入口）；长期事实已迁至 `docs/adr/`、`docs/参考/`、`docs/架构/`。每次会话结束**覆盖重写**，不追加流水账。

## 一、当前状态

- 当前分支：`chore/install-reliability`（从 `main` `43acd38` 切出，未合并、未 push），本轮完成“安装链路可复现性”四项（前 3 项已本地提交并含文档补充提交，第 4 项在工作区待验收提交）：
  1. **npm 12.2.3 + `allowScripts`**（`7467c0f`）：`server/package.json` 增加 `"allowScripts": { "better-sqlite3": false }`；用 npm 12.2.3 重建 `server/package-lock.json`（移除手工维护的 `gypfile: false`）；`.github/workflows/ci.yml` 在 setup-node 后固定安装 npm 12.2.3；`README.md`、`AGENTS.md`、技术栈文档已同步。注意 npm 12.2.3 的 engines 要求 Node `^22.22.2 || ^24.15.0 || >=26.0.0`。
  2. **FFmpeg 固定官方源**（`274c5cf`）：FFmpeg 脚本默认固定到 BtbN `autobuild-2026-12-21-12-44` 的 `ffmpeg-N-130505-g065ec55e1d-win64-lgpl-shared.zip`（SHA256 `822ea469593ef11b9c59770042b9663d1612e921cf5364190553648175e5cebc`）；下载顺序为环境变量覆盖 > BtbN 官方 Release > 本仓库 Release 备用镜像 > `gh-proxy.com` / `gh-proxy.org` 代理官方与备用镜像地址，下载后强制校验 SHA256，不通过则删包换源。
  3. **FFmpeg 命名清理**（本次本地提交）：脚本 `install-ffmpeg-full.ps1` → `install-ffmpeg.ps1`，本机 vendor 目录 `server/vendor/ffmpeg-full` → `server/vendor/ffmpeg`，安装期覆盖变量 `FFMPEG_FULL_URL` → `FFMPEG_URL`（`FFMPEG_DIR` 不变）；代码默认路径/注释、`server/package.json` postinstall、`scripts/build-release.ps1`、CI vendor 缓存、`scripts/check-docs.mjs` 与现行文档同步；`docs/archive/` 保持只读不改。
  4. **第三方二进制备用镜像 + icloudpd 固定校验**（`a1451f2` 之后，工作区未提交）：本仓库 GitHub Release `vendor-binaries` 已上传 `ffmpeg-N-130505-g065ec55e1d-win64-lgpl-shared.zip`（asset id 919346815）与 `icloudpd-1.35.0-windows-amd64.exe`（asset id 919346813）并更新说明；两个安装脚本均支持官方源 → 本仓库镜像 → 代理官方/镜像逐源回退，icloudpd 固定大小 `21972985` + SHA256 `52a277aa29f64aaa7116fcc1af50a45153d0476109d65d77c31d2861845c9eea`。已实测官方源失效时经代理下载本仓库镜像校验通过。旧附件 `ffmpeg-full.zip` 与旧版 `ffmpeg-lgpl-shared.zip` 已从该 Release 删除，当前仅保留上述两个新资产。
- 安装版本口径：`better-sqlite3@13.0.3` 预编译二进制最低要求 Node ≥22；`allowScripts` 最低要求 npm 11.19.1+（当前配置显式拒绝 `better-sqlite3` 安装脚本）；项目统一基线 npm 12.2.3（lockfile 与 CI 均固定该版本，其 engines 要求 Node `^22.22.2 || ^24.15.0 || >=26.0.0`）。Node 26.15.1 自带 npm 11.21.3 也能加载预编译并识别显式拒绝，但默认安全策略弱于 npm 12。
- 本机 Node/npm 环境：用户真实安装在 `D:\nodejs`，2026-12-22 已通过管理员权限升级到 Node v26.15.1 + npm 12.2.3（官方 Node zip SHA256 校验通过；zip 自带 npm 11.21.3，在 Node 26 下运行 `npm install -g npm@12.2.3` 报 `Class extends value undefined is not a constructor or null`，改为下载 npm 12.2.3 官方包并校验 SHA512/SHA1 后直接替换 `D:\nodejs\node_modules\npm`；`global` 16 项与 `cache` 均保留）。已验证 `D:\nodejs\node.exe -v`=v26.15.1、`D:\nodejs\npm.cmd -v`=12.2.3、`npx.cmd -v`=12.2.3、`npm pkg get` 正常、better-sqlite3 加载 SQLite 3.53.4 正常、后端测试 689 通过 / 3 skip / 0 fail；用户终端 PATH 命中的是 `D:\nodejs\npm.cmd`。`D:\nodejs` 目录 ACL 对当前用户只读，后续升级仍需管理员权限。此前“本机 npm 10.9.8”是助手工具壳自带运行时，不是用户环境。
- 已合并到 `main` 的前序状态：CI 在 `windows-latest` 上执行 `scripts/check.sh`（含 `tzutil` 时区步骤）；绿色包首启菜单（默认 `<程序根>\data`，选「指定目录...」后写 `<所选目录>\data`）；默认数据根统一为 `<项目根>/data/{PhotoLib,cache,logs}`（ADR-0011、ADR-0012，一次性迁移工具已移除）。
- 用户明确暂不做：源码模式 `start:log` / `dev:log`（源码运行仍只输出终端；绿色包启动器写 `<数据根>/logs/server.log`）。
- 真实库状态：4 个库——id 1「我的相册」（真实数据，禁测试写入）、id 7「测试照片库」、id 8「相册」、id 9「w d」（后三个为假数据）；数据根已统一为 `data/`；当前代码 schema 基线 `meta.db v11` / `library.db v10`。

## 二、下一步

1. 等待用户验收当前分支；验收通过后合并 `main`、推送远程并观察 CI（重点确认 `Pin npm 12.2.3` 与干净 Windows runner 上的 `server` `npm ci` 通过），随后清理已合并分支。
2. 剩余发布项按需：发布 zip 校验和；`release/.cache` 与 `release/stage` 可在需要时清理，下次打包会自动重建/重下。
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