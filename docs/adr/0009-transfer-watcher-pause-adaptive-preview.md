# ADR-0009：同步/导入期间暂停目录监听 + 自适应预览扫描

- 状态：已采纳；**后续补充（2026-12-21 复核）**：前端设置入口已从「高级 / 性能」迁到照片库卡片的「iCloud 同步设置」，界面正面文案为「同步 / 导入时实时刷新」（关闭 = 暂停目录监听的默认推荐态，开启 = 实时监听）；数据库字段 `pause_watcher_during_transfer` 与后端语义不变。**2026-12-25 被 ADR-0014 取代（已实现）**：`previewScan.ts` 自适应预览触发器、`IMPORT_SCAN_EVERY_FILES` / `IMPORT_SCAN_MIN_INTERVAL_MS` 与用户实时刷新开关均已删除；搬运期改为导入按资产组回调 / 同步落位采集 watcher 把稳定路径交给 `registrationPump` 做事件驱动增量登记；历史列 `pause_watcher_during_transfer` 已由 `meta.db v12` 删除；状态字段已改名 `watcherCollecting`（仅表示 watcher 处于落位采集模式）；本文其余内容仅作历史决策记录。
- 日期：2026-12-18
- 相关：ADR-0002（watcher 与扫描后刷新）、ADR-0008（dataVersion）

## 背景

批量落盘时 watcher 开着有两类浪费：

- 原生/`chokidar` 的写稳定确认（`awaitWriteFinish` 每 100ms stat 一次、连查 2s）会为每个新文件反复 stat；
- 事件持续不断，watcherScheduler 把扫描压成一串重复全库扫描，搬运期间还可能与下载/复制争抢磁盘。

导入此前已经停 watcher，用固定「每 100 个文件且间隔 ≥20 秒」周期扫描兜底，仍有两个体验/性能问题：

1. 首批 100 个文件之前照片墙一直是空的，首屏慢；大库导入时固定 100 个又可能派发几十次全库扫描；
2. iCloud 同步没有接入这套机制，下载期间仍靠 watcher 事件扫描，结束也没有可靠的兜底扫描（取消/异常退出时尤其容易漏入库）。

## 决定

1. **每库设置** `libraries.pause_watcher_during_transfer`（meta.db v10，默认 1），在「设置 → 照片库 → 高级 / 性能」按库开关：
   - 开启（默认）：导入/同步开始时只停本库 watcher，搬运期间由共享的 `scanner/previewScan.ts` 自适应预览触发器派发扫描，结束时做一次最终全量扫描再恢复监听；
   - 关闭：保留 watcher 实时监听，不额外派发周期预览扫描（旧行为）。
2. **自适应节奏（首屏快、后续稀）**：
   - 首轮：5 个落位/下载项 + 2 秒（实际取 `min(5, IMPORT_SCAN_EVERY_FILES)`、`min(2000, IMPORT_SCAN_MIN_INTERVAL_MS)`，方便测试与关闭）；
   - 后续：文件阈值与最小间隔从基准值逐轮翻倍，最多 8 倍；间隔封顶 120 秒；`IMPORT_SCAN_EVERY_FILES=0` 完全关闭周期预览；
   - 单飞、fire-and-forget，不阻塞搬运；扫描在忙时跳过且不推进轮次；丢轮不影响正确性，由收尾全量扫描兜底。
3. **同步收尾语义**：暂停 watcher 的同步进入终态（正常退出 0、异常退出、取消、索引重试耗尽、会话过期、spawn 失败）时不直接写终态，而是进入 `phase='finalizing'`（`status` 保持 `running`）：按库作用域 `runScan('sync')` 全量对账 → 恢复 watcher → 写 `done`/`error`/`cancelled` 与 `finishedAt`。期间不可取消、同库新任务/删库被挡住；前端 SyncButton 显示「收尾中…」。
4. **产品告知**：`syncState.watcherPaused` / `importState.watcherPaused` 通过 `/api/stats` 与同步接口下发，前端状态行追加「已暂停目录监听，期间定时刷新预览」；设置项带完整说明。

## 后果

- 导入/同步大批量落盘时不再被 watcher 逐文件 stat 和事件风暴拖慢；照片墙首批约几秒内可见（前 5 项），大任务后段扫描频率显著下降。
- 同步在正常结束、取消、异常退出时都能把已下载文件入库后才结束任务，不会出现「任务已结束但文件未入库」。
- 关闭开关的库恢复旧行为：watcher 实时感知，无周期预览；两条路径都在 `finally`/收尾中恢复监听。
- 预览扫描仍是全库扫描（未做限定 `import/`/`icloud/` 目录），大库首轮全库遍历成本仍在；后续若成为瓶颈再做限定目录扫描。