# ADR-0006：数据根与绿色离线包

- 状态：已采纳（2026-12-17 校验；绿色离线包 4 步已收口并合入 main）
- 相关代码：`server/src/core/dataRoot.ts`、`scripts/build-release.ps1`、`scripts/release/`
- 相关文档：`docs/绿色离线包使用说明.md`、根 `README.md`

## 背景

用户要把应用分享给「不会敲 npm、网络也差」的人使用。开发模式的数据默认在仓库内 `server/cache` 与 `PhotoLib`，但绿色包解压目录可能只读/被替换，需要可写数据目录整体外置，同时保留开发环境零变化；分发还要处理许可、日志、忘记密码后路。

## 选项

1. 只做源码安装说明（npm install / 构建 / 配置环境变量）：对目标用户门槛过高。
2. 为每个数据目录提供单项环境变量覆盖：半迁移状态容易让数据散落，排障困难。
3. 只做绿色离线包一条路线：包内便携 `node.exe`、`web/dist`、`server/dist`、生产 `node_modules`、预放 `vendor` 与 `启动.bat`；数据根整体由 `data-dir.txt` 决定。
4. 开源分享准备与绿色包并行铺开：重复劳动，且 CI/二进制约验可后置。

## 决定

- **所有数据路径由一个数据根决定**：程序根存在 `data-dir.txt`（首个非空、非 `#` 行一行路径）时，`cache/` 与 `PhotoLib/` 整体位于该目录下；无该文件则使用仓库内默认（开发环境不变）。不做单项环境变量覆盖；已有库绝对路径仍以 `meta.db` 为准，改数据根只影响之后新建的库。
- **分发只做绿色离线包一条路线**：`npm run release` 产出 win-x64 zip；`启动.bat` 首次选数据目录（强制简体中文弹窗）→ `run-server.ps1` 检查端口占用者命令行是否本目录 `server\dist\index.js`，否则自动改用 8900 起空闲端口 → 隐藏帮助进程等端口就绪后开浏览器 → 日志追加 `<数据根>/logs/server.log`（5MB 滚一份旧文件）。
- 包根提供 `重置管理员密码.bat`（包内 `node.exe` 跑编译好的 `server/dist/scripts/resetAdminPassword.js`，走同一数据根），补齐包内无 tsx 的离线后路。
- 许可与说明随包交付：根 `LICENSE`（MIT）、`THIRD-PARTY-NOTICES.md`、`docs/绿色离线包使用说明.md`（打包为 `使用说明.md`）；依赖从开发机 `node_modules` 拷贝后 `npm prune --omit=dev`（避免 better-sqlite3 现场 node-gyp），便携 node 从 nodejs.org 下载并校验 SHA256，zip 用 .NET ZipFile 写避免中文乱码。
- 开源分享准备中未做项（CI、二进制 SHA256 校验等）按需后置评估；源码不入绿色包。

## 后果

- 开发模式保持原路径不变；绿色包可在程序目录只读情况下运行，数据与日志集中在用户选择的数据根，备份/搬家只需搬一个目录。
- 启动器兼容 PowerShell 5.1（UTF-8 BOM），修过静态页被库作用域闸拦 401、首启页被误渲染登录页等实机问题。
- 后续新增持久化文件必须落在数据根下（`cache/` 或 `PhotoLib/`），不得散落到程序目录或系统临时目录。