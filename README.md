# iCloud 减容与本地照片库

**把 iCloud 装不下的照片和视频搬回自己的硬盘，并可以通过照片墙浏览它们。**

iCloud 免费空间装不下手机拍的视频，扩容要按月付费。这个项目把内容下载到自己的电脑，确认无误后删掉云端腾空间，再在本地提供一套照片墙界面。删云端的前提是本机确实有一份，所以同步、核对、迁移都偏保守。

![照片墙](docs/images/photowall.jpg)

## 它做什么

| | 做什么 | 怎么做 |
|---|---|---|
| **备份** | 删云端之前本机先有一份 | 网页登录 iCloud，全量或增量同步到库里的云端目录 `icloud/` |
| **减容** | 把云端占用降回免费额度 | 云端对齐检查清掉「云端已删、本地还留」的残留；视频迁移把大件搬进 `import/` 再删云端原件 |
| **浏览** | 搬回来的东西能看见、能找到 | 整库虚拟滚动照片墙、三字符搜索、实况按住播放、视频流式播放 |

单机本地应用：索引、数据库、缩略图都在本机，断网也能翻。定位与适用场景见 [`docs/产品定位.md`](docs/产品定位.md)，详细操作（两个目录、同步/导入、对齐检查、视频迁移、账号与数据安全）见 [`docs/使用指南.md`](docs/使用指南.md)。

主要能力：

- 整库虚拟滚动照片墙；实况照片按住播放；视频 HTTP Range 流式播放与自动封面
- 文件名/日期 FTS5 三字符搜索，结果同样可无限滚动
- 网页登录 iCloud，本地全量/增量同步；多库隔离、账号登录与单会话接管
- 本地目录导入/浏览器上传：日期解析、自动归置、实况配对、重名处理、缺失 EXIF 补写
- 云端对齐检查（只读云端、只删本地残留）与视频迁移（先删云端、再搬本地并留台账）
- 深浅双主题、日期导航、筛选（来源 × 类型）、重复检测、失败缩略图重试

## 快速开始

### 方式一：绿色离线包（不装环境）

解压后双击 `启动.bat`，按提示选择数据目录即可使用；详见 [`docs/绿色离线包使用说明.md`](docs/绿色离线包使用说明.md)。打包命令（仓库根执行）：

```powershell
npm run release
```

产出 `release\iCloudPhoto-v<版本>-win-x64.zip`；version 取根目录 `package.json`。

### 方式二：源码运行

环境要求：Windows 10/11、Node.js 22+；首次装依赖会下载 FFmpeg（约 80MB）与 icloudpd 到 `server/vendor/`。

```powershell
Set-Location .\server
npm ci          # 必须用 npm ci，不要 npm install（会洗掉 better-sqlite3 的 gypfile:false）
Set-Location ..\web
npm ci
```

开发模式（两个终端）：

```powershell
Set-Location .\server; npm run dev
Set-Location .\web;    npm run dev    # 打开 http://localhost:5173
```

生产模式（前端构建一次，由后端单端口托管）：

```powershell
Set-Location .\web;    npm run build
Set-Location ..\server; npm start     # 打开 http://127.0.0.1:8899
```

首次打开会进入管理员设置页（账号/昵称可预填，密码由用户自设，无公开默认口令），随后在引导中建库、链接 iCloud 或导入本地目录。

### 校验与格式化

```bash
bash scripts/check.sh                    # 提交前闸门：prettier → 守卫 → 后端 → 前端 → 构建
# Windows 用 Git Bash： & "C:\Program Files\Git\bin\bash.exe" scripts/check.sh
npm run format / npm run format:check    # 仓库根执行；只覆盖代码，不含 docs/ 与 *.md
```

## 文档地图

| 想知道 | 去哪看 |
|---|---|
| 第一次怎么用、有哪些安全注意 | [`docs/使用指南.md`](docs/使用指南.md) |
| 系统架构（5 篇，唯一事实源） | [`docs/架构/index.md`](docs/架构/index.md)（入口；旧 HTML 待验收后归档） |
| 当前分支/未提交/下一步 | [`docs/CONTEXT-项目上下文快照.md`](docs/CONTEXT-项目上下文快照.md) |
| AI/协作者最短入口 | [`AGENTS.md`](AGENTS.md) |
| 长期决策（日期/扫描/删除/权限/性能/数据根） | [`docs/adr/README.md`](docs/adr/README.md) |
| 环境、数据根、技术栈 | [`docs/参考/技术栈与运行环境.md`](docs/参考/技术栈与运行环境.md) |
| 环境变量 / HTTP API | [`docs/参考/配置与环境变量.md`](docs/参考/配置与环境变量.md) / [`docs/参考/API.md`](docs/参考/API.md) |
| 踩坑、黑盒行为与实测 | [`docs/参考/踩坑与实测.md`](docs/参考/踩坑与实测.md) |
| 产品边界 / 不做清单 | [`docs/产品定位.md`](docs/产品定位.md) / [`docs/参考/不做清单与产品边界.md`](docs/参考/不做清单与产品边界.md) |
| 绿色离线包使用说明 | [`docs/绿色离线包使用说明.md`](docs/绿色离线包使用说明.md) |
| 全部文档索引 | [`docs/README.md`](docs/README.md) |

## 安全提醒

- **应用内删除永久生效**：直接删磁盘源文件，无回收站；`PhotoLib/` 是唯一原件，`server/cache/` 可重建。
- **不要暴露公网**：有账号登录与单会话接管，但没有 HTTPS、没有登录失败限流；外网访问请走 WireGuard/Tailscale。
- **不要手动整理 `PhotoLib/lib<id>/`**：要加照片走「导入」或「上传」；iCloud cookie 明文存在 `server/cache/lib<id>/`，注意备份分享安全。
- 云端对齐检查只清本地 `icloud/` 残留；视频迁移是唯一主动删云端的受控路径（只进 iCloud 最近删除，空间需自己去清空）。

## 许可证与致谢

项目以 [MIT](LICENSE) 许可发布；随绿色包分发的第三方组件见 [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md)。

感谢 [icloudpd](https://github.com/icloud-photos-downloader/icloud_photos_downloader)、[FFmpeg](https://ffmpeg.org/)、[sharp](https://sharp.pixelplumbing.com/)、[exiftool](https://exiftool.org/)、[@tanstack/vue-virtual](https://tanstack.com/virtual) 等开源项目。