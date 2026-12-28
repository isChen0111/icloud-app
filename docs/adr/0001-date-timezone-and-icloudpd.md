# ADR-0001：日期时间口径与 icloudpd 下载参数

- 状态：已采纳（2026-12-17 校验；2026-12-28 修订 iCloud 下载 EXIF 补写口径并完成历史补写清理/误标修正）
- 相关代码：`server/src/db/libraryMigrations.ts`、`server/src/metadata/dateResolver.ts`、`server/src/metadata/exifWrite.ts`、`server/src/scanner/ingest.ts`、`server/src/import/resolveDate.ts`、`server/src/import/fsImport.ts`、`server/src/icloudpd/sync.ts`
- 相关文档：`docs/架构/02-媒体处理.md`、`docs/参考/踩坑与实测.md`；历史调研见 `docs/archive/日期解析调研与改进方案-2026-12-17.md`

## 背景

照片拍摄时间来自 EXIF、容器元数据、目录与文件 mtime 等多个来源，早期实现混用 UTC `Z` 与硬编码 `+08:00`，排序与按月分组曾错位；icloudpd 的 `--set-exif-datetime` 与 `--xmp-sidecar` 对下载结果影响不同——旧版同步传 `--set-exif-datetime` 后会给缺日期 JPEG 补写 EXIF 并改变本地字节数，导致云端删除清单（按原始大小匹配）找不到云端记录，也可能让上游误判为未下载而重复下载。用户主要在本机（中国时区）使用，需要准确、可兜底且尽量不改动原始文件的方案。

## 选项

1. 纯 UTC 存储/展示：跨时区可换算但按月分组按 UTC 切分，不符合用户看本地壁钟的习惯。
2. 统一以拍摄地时区还原：需要可靠读取时区偏移或 XMP sidecar，复杂且很多文件无偏移信息。
3. 本地壁钟 + UTC 双语义：按元数据优先级解析，同时保存本地时间与 UTC，展示按本地壁钟。
4. iCloud 下载补写 EXIF 的方式：保留 `--set-exif-datetime` / 下载后由项目补写 / 不补写保持原片字节；导入目录是否单独补写。

## 决定

- **统一以「运行本程序机器的本地时区」作为日期展示与计算口径**；日期模型 v10 收尾为 `taken_at_utc`（排序）、`taken_at_local`（展示与按月分组）、`tz_offset_minutes`、`tz_source`、`date_source`、`date_confidence`、`date_precision`、`date_raw`；移除旧 `date_taken` 兼容列与兼容补丁。
- 解析顺序以标准元数据优先，目录与 mtime 兜底；拒绝 `0000` / `1970` / `1904` 等哨兵；文件内容未变时 mtime 变化不覆盖高置信度日期，元数据被剥离时保留可信旧值，真实替换文件才重算；强制重探不覆盖人工值。
- **iCloud 下载不传 `--set-exif-datetime`，也不做项目收尾补写**：保持云端原片字节不变，删除清单按本地 `file_size` / `taken_at_local` 即可匹配云端原始记录，数据库丢失后重扫也不会丢失云端原始大小；`icloud/` 下缺日期 JPEG 用目录 + mtime 兜底（低置信度）。若以后上游能稳定按 asset ID 对账或安全补写，再单独评估。
- **历史旧版补写文件已清理，识别规则不误伤原生照片**：旧版 `--set-exif-datetime` 补写过的 JPEG 仅在 `icloud/` 下、无 `OffsetTimeOriginal`/`OffsetTimeDigitized`、三时间一致并与目录/mtime 同秒、且**不含任何相机/原始元数据**（`Make`/`Model`/`Software`/`CreatorTool`/`XMPToolkit`/镜头曝光参数/GPS/实况 UUID 等）时标为 `exif-icloudpd-patched`（`medium` / `assumed-machine`）。2026-12-28 已用云端原片替换 lib1 的 8 张与 lib3 的 58 张真正被改写的 JPEG 并同步数据库；lib1 其余 94 张原本被误判的 `exif-icloudpd-patched` 原生照片经字节核对与云端原片一致，已重分类为 `exif-datetime` / `high`（1 张按 EXIF 亚秒为 `subsecond`）。真实照片库当前无残留 `exif-icloudpd-patched` 行。
- **导入/上传链路继续补写 JPEG EXIF**：`import/` 是用户自己掌控的资源，落位 `import/YYYY/MM/DD/` 后，对缺日期且 `canPatchExif=true` 的 JPEG 用 `metadata/exifWrite.ts` 写 `EXIF:DateTimeOriginal` / `EXIF:CreateDate`（必须带 `EXIF:` 组前缀，只改 EXIF 段、不生成多余 XMP），并保持 mtime 不变；上传缺原始 `lastModified` 或走 `mtime-upload-fallback` 时禁止补写，避免把服务器时间固化进原件。HEIC/PNG 与视频不补写（视频日期来自容器元数据）。
- **不启用 `--xmp-sidecar`**：避免为每份媒体多出伴生 `.xmp` 而牵动扫描/对齐/导入全链路；也不改变 `--directory`、默认 `YYYY/MM/DD`、`--until-found` 等现有同步参数。
- 已知限制写入方案文档：若把程序部署在海外时区机器，中国拍摄照片会按机器时区写入/转换；需保持运行机器时区与照片库常用时区一致，未来跨时区部署或需恢复拍摄地钟表时间时再评估库级时区配置或 XMP sidecar。

## 后果

- 数据与页面展示都以本地壁钟为准，排序用 UTC，跨日/跨月/跨年不漂移；旧的日期兼容代码已清理。
- 新下载的 iCloud 文件与云端字节一致，删除清单大小/日期天然匹配，不再新增“本地大小被改写”的历史包袱。
- 代价：iCloud 缺日期 JPEG 的日期只靠目录/mtime 兜底；把文件拷去外部软件查看时可能看不到 EXIF 拍摄时间，数据库与 mtime 同时丢失时最多退化到目录日精度。历史 160 张（实际替换 66 张 + 字节原本一致的原生照片 94 张）已清理/纠正，不再存在本地大小与云端原始大小不一致的 `exif-icloudpd-patched` 历史包袱。
- 没有 XMP sidecar 伴生文件，扫描/对齐/导入链路保持简单；代价是携带独立 XMP/IPTC 日期的极少数文件无法还原拍摄地时间，按机器本地时区计。
- 导入/上传链路使用同一 Resolver，并对 `import/` 下缺日期 JPEG 补写 EXIF 固化日期；上传缺原始 `lastModified` 或走 `mtime-upload-fallback` 时禁止补写，HEIC/PNG/视频不补写。
- Phase 2/3 的 XMP sidecar、IPTC、GPS 辅助时区等增强项暂缓，不在首版范围。