# 项目上下文快照（状态卡）

> 状态：现行  
> 最后校验日期：2026-12-22  
> 对应代码范围/提交：`main` `26cf857` + 分支 `fix/ps5-sha256`（修复安装脚本 PowerShell 5.1 `Get-FileHash` 兼容，待验收合并）  
> 唯一事实源声明：本文件只记录**易变状态**（当前分支/未提交改动、进行中任务、下一步、阻塞、待确认点、本轮入口）；长期事实已迁至 `docs/adr/`、`docs/参考/`、`docs/架构/`。每次会话结束**覆盖重写**，不追加流水账。

## 一、当前状态

- 已合并并推送到 `main`（`3835d39`，旧分支已删）：安装链路收口——npm 12.2.3 + `allowScripts`、FFmpeg 固定 BtbN 快照与命名清理、第三方二进制官方源 → 本仓库 Release `vendor-binaries` 备用镜像 → `gh-proxy.com` / `gh-proxy.org` 代理逐源回退、icloudpd 固定大小/SHA256；本仓库 Release 已上传两个新资产并删除旧 `ffmpeg-full.zip` 与旧版 `ffmpeg-lgpl-shared.zip`。
- 已合并并推送到 `main`（`26cf857`）：lockfile 修复与发布 zip 校验和——三份 `package-lock.json` 的 `resolved` 主机统一为 `https://registry.npmjs.org/`（版本与 integrity 不变）；删除写死镜像的 `server/.npmrc`；`scripts/build-release.ps1` 压出 zip 后生成同名 `.sha256` 校验文件（`sha256sum` 格式，UTF-8 无 BOM），本地已跑打包验证（174.6MB zip，SHA256 `f3488bd9…`）。旧 `fix/lockfile-registry` 分支待清理。
- `main` 该次推送的 CI（run `50975943092`）根目录 `npm ci` 已通过（`EALLOWREMOTE` 已解决），失败在 `Install server dependencies`：npm postinstall 调用的 Windows PowerShell 5.1 找不到 `Get-FileHash` cmdlet（干净 `windows-latest` runner 复现，FFmpeg 已下载完但校验步骤报错）。
- 当前分支 `fix/ps5-sha256`（未合并、未 push）：`server/scripts/install-ffmpeg.ps1` 与 `install-icloudpd.ps1` 的 `Get-Sha256Hex` 改为 .NET `SHA256` 流式读取，不用 `Get-FileHash`；PS 5.1 实测 icloudpd 已有文件校验通过、FFmpeg 压缩包哈希匹配固定值；`docs/参考/踩坑与实测.md` 同步。
- 安装版本口径：`better-sqlite3@13.0.3` 预编译二进制最低要求 Node ≥22；`allowScripts` 最低要求 npm 11.19.1+（当前配置显式拒绝 `better-sqlite3` 安装脚本）；项目统一基线 npm 12.2.3（lockfile 与 CI 均固定该版本，其 engines 要求 Node `^22.22.2 || ^24.15.0 || >=26.0.0`）。Node 26.15.1 自带 npm 11.21.3 也能加载预编译并识别显式拒绝，但默认安全策略弱于 npm 12。
- 本机 Node/npm 环境：用户真实安装在 `D:\nodejs`，2026-12-22 已通过管理员权限升级到 Node v26.15.1 + npm 12.2.3（官方 Node zip SHA256 校验通过；zip 自带 npm 11.21.3，在 Node 26 下运行 `npm install -g npm@12.2.3` 报 `Class extends value undefined is not a constructor or null`，改为下载 npm 12.2.3 官方包并校验 SHA512/SHA1 后直接替换 `D:\nodejs\node_modules\npm`；`global` 16 项与 `cache` 均保留）。已验证 `D:\nodejs\node.exe -v`=v26.15.1、`D:\nodejs\npm.cmd -v`=12.2.3、`npx.cmd -v`=12.2.3、`npm pkg get` 正常、better-sqlite3 加载 SQLite 3.53.4 正常、后端测试 689 通过 / 3 skip / 0 fail；用户终端 PATH 命中的是 `D:\nodejs\npm.cmd`。`D:\nodejs` 目录 ACL 对当前用户只读，后续升级仍需管理员权限。此前“本机 npm 10.9.8”是助手工具壳自带运行时，不是用户环境。
- 已合并到 `main` 的前序状态：CI 在 `windows-latest` 上执行 `scripts/check.sh`（含 `tzutil` 时区步骤）；绿色包首启菜单（默认 `<程序根>\data`，选「指定目录...」后写 `<所选目录>\data`）；默认数据根统一为 `<项目根>/data/{PhotoLib,cache,logs}`（ADR-0011、ADR-0012，一次性迁移工具已移除）。
- 用户明确暂不做：源码模式 `start:log` / `dev:log`（源码运行仍只输出终端；绿色包启动器写 `<数据根>/logs/server.log`）。
- 真实库状态：4 个库——id 1「我的相册」（真实数据，禁测试写入）、id 7「测试照片库」、id 8「相册」、id 9「w d」（后三个为假数据）；数据根已统一为 `data/`；当前代码 schema 基线 `meta.db v11` / `library.db v10`。

## 二、下一步

1. 等待用户验收 `fix/ps5-sha256`；验收通过后合并 `main`、推送远程并观察 CI（确认干净 Windows runner 上根/server/web 三处 `npm ci`、postinstall 与测试闸门全部通过），随后清理 `fix/ps5-sha256` 与已合并的 `fix/lockfile-registry` 分支。
2. 剩余发布项按需：`release/.cache` 与 `release/stage` 可在需要时清理，下次打包会自动重建/重下。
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