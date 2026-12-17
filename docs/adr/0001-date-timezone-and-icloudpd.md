# ADR-0001：日期时间口径与 icloudpd 下载参数

- 状态：已采纳（2026-12-17 校验；日期模型 v10 已合入 main）
- 相关代码：`server/src/db/libraryMigrations.ts`、`server/src/metadata/dateResolver.ts`、`server/src/scanner/ingest.ts`、`server/src/import/resolveDate.ts`、`server/src/icloudpd/sync.ts`
- 相关文档：`docs/架构/02-媒体处理.md`、`docs/参考/踩坑与实测.md`；历史调研见 `docs/archive/日期解析调研与改进方案-2026-12-17.md`

## 背景

照片拍摄时间来自 EXIF、容器元数据、目录与文件 mtime 等多个来源，早期实现混用 UTC `Z` 与硬编码 `+08:00`，排序与按月分组曾错位；icloudpd 的 `--set-exif-datetime` 与 `--xmp-sidecar` 对下载结果影响不同，用户主要在本机（中国时区）使用，需要准确、可兜底且改动原始文件最少的方案。

## 选项

1. 纯 UTC 存储/展示：跨时区可换算但按月分组按 UTC 切分，不符合用户看本地壁钟的习惯。
2. 统一以拍摄地时区还原：需要可靠读取时区偏移或 XMP sidecar，复杂且很多文件无偏移信息。
3. 本地壁钟 + UTC 双语义：按元数据优先级解析，同时保存本地时间与 UTC，展示按本地壁钟。
4. icloudpd 保留 `--set-exif-datetime` / 改用 `--xmp-sidecar` / 两者都开或都关。

## 决定

- 日期模型收尾为 v10：`taken_at_utc`（排序）、`taken_at_local`（展示与按月分组）、`tz_offset_minutes`、`tz_source`、`date_source`、`date_confidence`、`date_precision`、`date_raw`；移除旧 `date_taken` 兼容列与兼容补丁。
- 解析顺序以标准元数据优先，目录与 mtime 兜底；拒绝 `0000` / `1970` / `1904` 等哨兵；文件内容未变时 mtime 变化不覆盖高置信度日期，元数据被剥离时保留可信旧值，真实替换文件才重算；强制重探不覆盖人工值。
- **保留 icloudpd 的 `--set-exif-datetime`**，统一以「运行本程序机器的本地时区」作为日期展示与计算口径；icloudpd 补写的无偏移 EXIF 标为 `exif-icloudpd-patched`（`medium` / `assumed-machine`），`icloud/` 下无 EXIF 时以目录 + mtime 作低置信度兜底。
- **不启用 `--xmp-sidecar`**：避免为每份媒体多出伴生 `.xmp` 而牵动扫描/对齐/导入全链路；也不改变 `--directory`、默认 `YYYY/MM/DD`、`--until-found` 等现有同步参数。
- 已知限制写入方案文档：若把程序部署在海外时区机器，中国拍摄照片会按机器时区写入/转换；需保持运行机器时区与照片库常用时区一致，未来跨时区部署或需恢复拍摄地钟表时间时再评估库级时区配置或 XMP sidecar。

## 后果

- 数据与页面展示都以本地壁钟为准，排序用 UTC，跨日/跨月/跨年不漂移；旧的日期兼容代码已清理。
- 没有 XMP sidecar 伴生文件，扫描/对齐/导入链路保持简单；代价是携带独立 XMP/IPTC 日期的极少数文件无法还原拍摄地时间，按机器本地时区计。
- 导入与上传链路使用同一 Resolver；上传缺原始 `lastModified` 或走 `mtime-upload-fallback` 时禁止补写 JPEG EXIF，避免把服务器时间固化进原件。
- Phase 2/3 的 XMP sidecar、IPTC、GPS 辅助时区等增强项暂缓，不在首版范围。