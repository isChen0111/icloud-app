# 第三方组件与许可

本项目自身以 MIT 许可发布（见根目录 `LICENSE`）。绿色离线包里还打包了下列第三方组件，
它们各自的许可与版权归原作者所有。**下表只是索引，遇到歧义以各组件随附的许可原文为准。**

| 组件 | 版本 | 许可 | 在包里的位置 / 说明 |
| --- | --- | --- | --- |
| [Node.js](https://nodejs.org/) | 22.x（Windows x64 便携版，仅 `node.exe`） | MIT | 程序根 `node.exe`；许可文本见 <https://github.com/nodejs/node/blob/main/LICENSE> |
| [FFmpeg](https://ffmpeg.org/)（BtbN lgpl-shared 构建） | N-130505-g065ec55e1d（2026-12-21 autobuild） | LGPL v2.1+（动态链接） | `server/vendor/ffmpeg/ffmpeg-N-130505-g065ec55e1d-win64-lgpl-shared/`，同目录带 `LICENSE.txt`。本项目只通过命令行调用其可执行文件、动态链接其 DLL，未修改源码 |
| [icloudpd](https://github.com/icloud-photos-downloader/icloud_photos_downloader) | 1.35.0 | MIT | `server/vendor/icloudpd-1.35.0-windows-amd64.exe`，作为独立进程调用 |
| [sharp](https://sharp.pixelplumbing.com/)（含 libvips） | 0.35.x | Apache-2.0（libvips 为 LGPL-2.1+） | `server/node_modules/sharp` 及其平台包 |
| [better-sqlite3](https://github.com/WiseLibs/better-sqlite3)（含 SQLite） | 13.x | MIT（SQLite 为 Public Domain） | `server/node_modules/better-sqlite3` |
| [exiftool-vendored](https://github.com/photostructure/exiftool-vendored.js)（含 Phil Harvey 的 exiftool） | 39.x | 包装层 MIT；exiftool 为 Artistic-1.0 或 GPL 双许可 | `server/node_modules/exiftool-vendored*` |
| [Fastify](https://fastify.dev/) 及 `@fastify/*` 插件 | 5.x | MIT | `server/node_modules` |
| [Vue](https://vuejs.org/)、[Pinia](https://pinia.vuejs.org/)、[Vite](https://vite.dev/)、`@tanstack/vue-virtual` | 见 `web/package-lock.json` | MIT | 已编译进 `web/dist` |
| 其余 npm 依赖 | 见 `server/package-lock.json` | 以各自包内 `LICENSE` 为准 | `server/node_modules` |

说明：

- 绿色离线包里的 `server/node_modules` 是正式依赖（已去掉开发依赖），每个包的目录里都带着自己的 `LICENSE`。
- FFmpeg 选用 **lgpl-shared** 构建（没有启用 GPL 组件），本项目只调用其命令行、不修改 FFmpeg 源码；
  二进制取自 FFmpeg 官网 Windows 下载页列出的构建方 [BtbN/FFmpeg-Builds](https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases) 的固定 autobuild 快照，安装时校验 SHA256。
  如果将来换成 GPL 构建，需要重新评估本项目整体的分发许可。
- 备用镜像：本仓库 GitHub Release `vendor-binaries` 原样转载上述 FFmpeg 固定 zip 与 icloudpd 1.35.0 exe，仅在官方源不可用时作为下载回退；未修改二进制，许可证与来源同上。