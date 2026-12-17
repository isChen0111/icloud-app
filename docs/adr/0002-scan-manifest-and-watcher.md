# ADR-0002：扫描清单、热监听与扫描后刷新策略

- 状态：已采纳（2026-12-17 校验；扫描清单重构与收集优化已合入 main）
- 相关代码：`server/src/scanner/`、`server/src/db/libraryMigrations.ts`（v7 `media_manifest`）、`web/src/stores/tasks.ts`
- 相关文档：`docs/扫描机制重构设计.md`、`docs/性能审查与优化方案.md`

## 背景

万级媒体库启动/切库/文件事件都会触发全量扫描，旧流程每轮重复探测未变化文件并全量 UPSERT；Windows 上 chokidar 为每个文件建监听会阻塞且占满 CPU；切库后照片墙已由前端重建，扫描结束若无变化却再次清空重拉，造成肉眼可见的二次刷新。

## 选项

1. 维持全量重探 + 全量写库：简单但万级库启动/切库等待长，磁盘与 CPU 开销高。
2. 目录指纹跳过（只记路径集合 SHA-256）：能跳过未变目录但无法按文件跳过探测，也发现不了同名文件内容变化。
3. `media_manifest` 文件级清单 + 可信条件校验 + 清单增量对账，无变化快速通道；watch 事件驱动限定扫描为后续阶段。
4. 扫描本身带取消：可实现但会破坏删除对账的完整性，半轮写入会让下一轮依据不可信。

## 决定

- `library.db` v7 新增 `media_manifest(rel_path PK, kind, size, mtime_ms)`；`app_meta.scan_manifest_v2` 存清单头 `{v:2, complete, savedAt}`。
- 自动扫描（启动/切库/watcher/导入）在清单可信且无差异时走无变化快速通道：跳过探测、入库、删除对账，仅做缩略图收尾。手动 `POST /api/scan` 强制全量重探；云端对齐校准与迁移定向校验回退显式要求完整对账。
- 清单信任条件必须同时满足：上次完整成功、遍历完整、无 stat 失败、无 `SCAN_LIMIT` 截断、清单与 `assets` 覆盖一致、无空签名、无跳过不可读；任一不满足就完整重探并重建（失败方向是多扫不漏扫）。只有本轮成功且安全条件满足才事务替换并置 `complete=true`。
- 删除资产只经 `deleteAssetById` 并同事务删清单行；`markAsImported` 同事务迁移清单键。
- watcher：Windows/macOS 走 Node 原生递归 `fs.watch`（写入稳定等待、自删白名单、代际失效保留），Linux/原生失败保留 chokidar 兜底；调度抽为 `watcherScheduler.ts` 纯状态机（1500ms 防抖、5000ms 最大等待、单飞、扫描中 dirty 最多补一轮、等待 `waitForScanIdle()` 不轮询）。
- 扫描不提供取消：扫描是删除对账的依据，中断会留下半轮状态；一键叫停只叫同步/导入/对齐/迁移。
- 扫描进度阶段可见：收集阶段并发遍历 + `stat` 重叠（`walkDirPool` + PQueue），遍历中显示「正在遍历目录…」并在拿到候选总数后立即显示总数；扫描结果带 `assetsChanged`，前端只在扫描确实改动资产或失败时刷新照片墙，切库后的无变化检查不再二次刷新。
- 同名同 size 同 mtime 原地覆盖由运行中的 watcher 或手动强制重探兜底；目录级增量扫描（watcher 事件带路径）属于后续阶段 C，不在本轮。

## 后果

- 无变化检查只做目录遍历 + 全量 stat + 清单校验，不再重复探测/写库；有变化只处理差异并复用未变化实况 MOV 的 UUID 提示。
- 清单校验在应用层用 Set 比对，避免 SQL 表达式 JOIN 平方级退化（详见踩坑台账）。
- 性能边界仍在每轮全量 stat，进一步提速需目录级增量设计；不得以放宽清单信任条件或删除对账保守性换吞吐。
- 前端轮询仍是唯一状态源；扫描态归到实际库（`scanProgress.libraryId`），避免切库后状态串库或退回空闲轮询。