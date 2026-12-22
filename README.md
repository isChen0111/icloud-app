# iCloud 减容与本地照片库

**把 iCloud 装不下的照片和视频搬回自己的硬盘，并可以通过照片墙浏览它们。**

iCloud 免费空间装不下手机拍的视频，扩容要按月付费。这个项目把内容下载到自己的电脑，确认无误后删掉云端腾空间，再在本地提供一套照片墙界面。删云端的前提是本机确实有一份，所以同步、核对、迁移都偏保守。

![照片墙](docs/images/photowall.jpg)

## 它做什么

| | 做什么 | 怎么做 |
|---|---|---|
| **备份** | 删云端之前本机先有一份 | 网页登录 iCloud，全量或增量同步到库里的云端备份目录 `icloud/` |
| **减容** | 把云端占用降回免费额度 | 云端对齐检查用云端清单核对本地，标出云端独有项并确认清理本地残留（补下载走同步，对齐窗口不逐项下载）；云端空间释放把大件视频迁进本地导入目录 `import/`，校验后删除云端原片 |
| **浏览** | 搬回来的东西能看见、能找到 | 整库虚拟滚动照片墙、三字符搜索、实况按住播放、视频流式播放 |

单机本地应用：索引、数据库、缩略图都在本机，本地浏览与搜索不依赖网络，同步和云端核对需要联网。定位与适用场景见 [`docs/产品定位.md`](docs/产品定位.md)，详细操作（两个目录、同步/导入、对齐检查、视频迁移、账号与数据安全）见 [`docs/使用指南.md`](docs/使用指南.md)。

## 核心能力

| 能力域 | 你能得到什么 |
|---|---|
| **备份与减容闭环** | 网页登录 iCloud 全量/增量同步；云端对齐检查标出云端缺失与本地残留，确认清理云端已删项（补下载用同步按钮）；空间释放按容量迁移视频，先删云端再落本地并留台账 |
| **大库流畅浏览** | 虚拟滚动 + 渐进大图、实况按住播放、视频 HTTP Range 流式播放、FTS5 三字符搜索、年月直达、来源 × 类型筛选 |
| **真正多库、多人使用** | 每库独立连接、监听、任务与状态；切库纯前端完成、不打断后台任务；本地账号、超管与单会话接管 |
| **目录监听与阶段化扫描** | 文件变化监听 + 增量入库；同步/导入期间可暂停监听，首屏预览先出、周期补扫、结束时全量对账 |
| **硬件自适应调度** | 按 CPU/内存分档分配总计算预算；视口缩略图最高优先、不固定预留槽位；扫描与后台缩略图共用弹性池按负载自动升降；支持自动 / 保守 / 性能预设 |
| **可靠媒体处理** | 日期解析兜底、实况配对、重名处理、缺失 EXIF 补写、纯 JS 视频探测快路径 + ffprobe 兜底、失败缩略图清单 |

## 快速开始

### 方式一：绿色离线包（不装环境）

解压后双击 `启动.bat`，按提示选择使用默认数据位置（`<程序根>\data`）或指定目录即可使用；详见 [`docs/绿色离线包使用说明.md`](docs/绿色离线包使用说明.md)。打包命令（仓库根执行）：

```powershell
npm run release
```

产出 `release\iCloudPhoto-v<版本>-win-x64.zip` 及同名 `.sha256` 校验文件；version 取根目录 `package.json`。下载后可用 `Get-FileHash .\iCloudPhoto-v<版本>-win-x64.zip -Algorithm SHA256` 对照 `.sha256` 文件核对完整性。

### 方式二：源码运行

环境要求：Windows 10/11、Node.js 22+（`better-sqlite3@13.0.3` 预编译二进制最低要求）、npm 11.19.1+（支持 `allowScripts`、跳过 `better-sqlite3` 安装脚本的最低版本；低于此版本可能触发 `node-gyp`）。项目统一基线为 npm 12.2.3（`npm install -g npm@12.2.3`），使用 npm 12.2.3 时 Node 需为 22.22.2+ / 24.15+ / 26+；细节见 [`docs/参考/技术栈与运行环境.md`](docs/参考/技术栈与运行环境.md)。首次装依赖会从官方 Release 下载 FFmpeg（BtbN，约 80MB）与 icloudpd（约 21MB）到 `server/vendor/`；官方源失败时回退本仓库 Release 备用镜像与国内代理，并校验 SHA256。国内网络如需 npm 镜像，可自行在本机设置 `npm config set registry https://registry.npmmirror.com`（仓库不写死镜像；lockfile 统一指向官方 registry，npm 会自动替换为本机配置的镜像）。

```powershell
Set-Location .\server
npm ci
Set-Location ..\web
npm ci
```

开发模式（两个终端）：

```powershell
Set-Location .\server; npm run dev
Set-Location .\web;    npm run dev    # 打开 http://localhost:5173
```

生产模式（前端与后端都构建后运行编译产物，由后端单端口托管）：

```powershell
Set-Location .\web;    npm run build
Set-Location ..\server; npm run build
npm start                              # 打开 http://127.0.0.1:8899
```

`npm start`、`npm run scan`、`npm run admin:reset` 均运行 `server/dist` 下的构建产物，不依赖 `tsx`；改过后端代码后需重新 `npm run build`。

源码模式默认数据根为项目根下的 `data/`：`data/PhotoLib/` 存照片原件，`data/cache/` 存数据库、缩略图与 cookies；可用项目根 `data-dir.txt` 整体外置（详见 [`docs/参考/技术栈与运行环境.md`](docs/参考/技术栈与运行环境.md)）。

首次打开会进入管理员设置页（账号/昵称可预填，密码由用户自设，无公开默认口令），随后在引导中建库、链接 iCloud 或导入本地目录。

### 校验与格式化

```bash
bash scripts/check.sh                    # 提交前闸门：prettier → 文档校验 → 守卫 → 后端 typecheck/build/test → 前端 → 构建
# Windows 用 Git Bash： & "C:\Program Files\Git\bin\bash.exe" scripts/check.sh
npm run format / npm run format:check    # 仓库根执行；只覆盖代码，不含 docs/ 与 *.md
```

推送到 GitHub 或提交 PR 后，`.github/workflows/ci.yml` 会在 `windows-latest` 上自动执行同一套闸门（Node 22，缓存 `server/vendor` 二进制），失败会在提交/PR 上标红。

## 文档地图

| 想知道 | 去哪看 |
|---|---|
| 第一次怎么用、有哪些安全注意 | [`docs/使用指南.md`](docs/使用指南.md) |
| 系统架构（5 篇，唯一事实源） | [`docs/架构/index.md`](docs/架构/index.md)（入口；旧单页 HTML 已归档 `docs/archive/架构设计文档.html`，只读） |
| 前端视觉与组件规范 | [`DESIGN.md`](DESIGN.md) |
| 当前分支/未提交/下一步 | [`docs/CONTEXT-项目上下文快照.md`](docs/CONTEXT-项目上下文快照.md) |
| AI/协作者最短入口 | [`AGENTS.md`](AGENTS.md) |
| 长期决策（日期/扫描/删除/权限/性能/弹性调度/数据根） | [`docs/adr/README.md`](docs/adr/README.md) |
| 环境、数据根、技术栈 | [`docs/参考/技术栈与运行环境.md`](docs/参考/技术栈与运行环境.md) |
| 环境变量 / HTTP API | [`docs/参考/配置与环境变量.md`](docs/参考/配置与环境变量.md) / [`docs/参考/API.md`](docs/参考/API.md) |
| 踩坑、黑盒行为与实测 | [`docs/参考/踩坑与实测.md`](docs/参考/踩坑与实测.md) |
| 产品边界 / 不做清单 | [`docs/产品定位.md`](docs/产品定位.md) / [`docs/参考/不做清单与产品边界.md`](docs/参考/不做清单与产品边界.md) |
| 绿色离线包使用说明 | [`docs/绿色离线包使用说明.md`](docs/绿色离线包使用说明.md) |
| 全部文档索引 | [`docs/README.md`](docs/README.md) |

## 安全提醒

- **应用内删除永久生效**：直接删磁盘源文件，无回收站；`PhotoLib/` 是唯一原件，`cache/`（源码默认 `data/cache/`）可重建。
- **不要暴露公网**：有账号登录与单会话接管，但没有 HTTPS、没有登录失败限流；外网访问请走 WireGuard/Tailscale。
- **不要手动整理 `PhotoLib/lib<id>/`**：要加照片走「导入」或「上传」；iCloud cookie 明文存在 `<数据根>/cache/lib<id>/`（源码默认 `data/cache/lib<id>/`），注意备份分享安全。
- 云端对齐检查只清本地 `icloud/` 残留；主动删云端只有两条受控路径——视频迁移，以及照片墙/详情页删除时勾选「同时从云端删除」。两者都先做本机变更检测并需人工确认，只进 iCloud 最近删除，空间需自己去清空。

## 许可证与致谢

项目以 [MIT](LICENSE) 许可发布；随绿色包分发的第三方组件见 [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md)。

感谢 [icloudpd](https://github.com/icloud-photos-downloader/icloud_photos_downloader)、[FFmpeg](https://ffmpeg.org/)、[sharp](https://sharp.pixelplumbing.com/)、[exiftool](https://exiftool.org/)、[@tanstack/vue-virtual](https://tanstack.com/virtual) 等开源项目。