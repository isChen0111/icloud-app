# 架构决策记录（ADR）

> 状态：现行
> 最后校验日期：2026-12-29
> 对应代码范围/提交：main `6d29f29`（2026-12-29；ADR-0001~0016）
> 唯一事实源声明：本目录是已拍板、长期有效决策的唯一事实源。模板固定四段：**背景 / 选项 / 决定 / 后果**；落定后不改正文，被推翻时新增一条并标注 `Supersedes ADR-xxxx`。

## 索引

| 编号 | 标题 | 主题 |
|---|---|---|
| [0001](./0001-date-timezone-and-icloudpd.md) | 日期时间口径与 icloudpd 下载参数 | 日期模型、时区、iCloud 不传 `--set-exif-datetime`（导入仍补写）、不启用 `--xmp-sidecar` |
| [0002](./0002-scan-manifest-and-watcher.md) | 扫描清单、热监听与扫描后刷新策略 | `media_manifest` 增量对账、watcher 调度、`assetsChanged`（切库扫描部分已由 0007 取代，刷新判定已由 0008 取代） |
| [0003](./0003-clouddiff-and-delete-safety.md) | 云端对齐与删除安全边界 | 单向对齐、变更检测、两条删云端受控路径、保留对账 |
| [0004](./0004-user-library-security.md) | 用户与库权限边界 | 库归属人、超管范围、单会话、无库级共享（单活跃库部分已由 0007 取代） |
| [0005](./0005-performance-tradeoffs.md) | 性能优化原则与取舍 | 先测量后优化、不拿正确性换速度；并发预算与自适应部分已由 0010 升级 |
| [0006](./0006-data-root-and-portable-release.md) | 数据根与绿色离线包 | `data-dir.txt`、便携运行、日志与密码重置后路 |
| [0007](./0007-per-library-runtime-and-adaptive-resources.md) | 多库独立运行时与硬件自适应资源调度 | 移除单活跃库、显式库上下文、每库状态/watcher/队列、全局槽位与 AIMD 后台降载（取代 ADR-0004 中单活跃库部分；固定槽位与自适应部分已由 0010 升级） |
| [0008](./0008-data-version-change-signal.md) | 用持久化 dataVersion 作为真实数据变更信号 | `app_meta.data_version` 仅真实变更递增、跨重启保持；体积/计数缓存、前端刷新、重复计数统一只认它（取代 ADR-0002/0005 中 `runId`/`assetsChanged` 刷新判定；前端刷新策略已由 ADR-0014 改为合并更新） |
| [0009](./0009-transfer-watcher-pause-adaptive-preview.md) | 同步/导入期间暂停目录监听 + 自适应预览扫描（历史，已被 0014 取代） | 每库默认停 watcher + 自适应预览（首屏快、后续稀），收尾全量扫描并恢复监听；原 `pause_watcher_during_transfer` 用户开关与 `previewScan` 自适应预览触发器及两个 `IMPORT_SCAN_*` 变量已被 ADR-0014 第 3/4 步及事件驱动修订取代：历史列 `pause_watcher_during_transfer` 已由 `meta.db v12` 删除；状态字段已改名 `watcherCollecting`（仅表示 watcher 处于落位采集模式） |
| [0010](./0010-elastic-qos-resource-scheduler.md) | 弹性 QoS 资源调度 | 总计算预算 + 全共享弹性池 + 交互优先（默认不固定保留，预留动态保留能力）+ 反馈自适应；重型解码优先级队列；`/api/stats.scheduler` 遥测与排队等待统计 |
| [0011](./0011-unified-default-data-root.md) | 统一默认数据根为 `<项目根>/data` | 默认 `data/{PhotoLib,cache,logs}`、`migrate:data-root` 迁移脚本、启动旧布局守卫（取代 ADR-0006 中默认布局部分；一次性迁移脚本与守卫部分已由 0012 取代） |
| [0012](./0012-remove-data-root-migration-tooling.md) | 移除一次性数据根迁移工具与旧布局启动守卫 | 删除 `migrate:data-root`、迁移模块与测试、旧布局检测与启动守卫，保留统一默认数据根（取代 ADR-0011 中迁移工具与守卫部分） |
| [0013](./0013-sync-interruption-recovery.md) | 同步中断分类、自动重试与统一「继续拉取」恢复口径 | `syncFailure` 三分类、网络错误最多重试 2 次（每次间隔 30s）、2 分钟无进展看门狗、会话失效不重试、所有恢复入口统一「继续拉取」且内部全量补漏 |
| [0014](./0014-decouple-asset-registration-and-thumbnail-work.md) | 扫描登记、缩略图工作队列与照片墙刷新解耦（已落地并验收） | 资产库为事实源；首期任务池只收缩略图/派生任务，不接管入库探测；扫描收尾不再批量入队；进度按 DB 统计；视口交互优先复用统一调度；缩略图完成不刷新照片墙、只替换单图；资产列表合并更新；同步/导入改为落位采集 watcher / 资产组回调 + 投递泵事件驱动增量登记，删除实时刷新开关与旧自适应预览；跨批实况主图/视频联合配对合并 |
| [0015](./0015-dependency-and-custom-code-boundaries.md) | 依赖治理与自研边界（已采纳；执行进展见评审文档） | Node 26 LTS 统一基线；官方 registry 安全审计与升级纪律；第三方二进制固定版本按流程升级；保留 `mp4Probe`、`dateResolver`、资源调度器、前端懒加载调度、`icloudpd` 适配等自研模块与测试/兜底边界 |
| [0016](./0016-database-migration-baseline-folding.md) | 数据库迁移基线折叠与最低兼容版本 | `meta.db` v14 基线折叠 v1~v13（最低兼容 v11），`library.db` v11 基线折叠 v1~v10（最低兼容 v10）；新库只记基线一行、兼容旧库直接经基线收敛；低于最低线或无账本旧库拒绝启动；旧迁移体不改，只留作测试夹具 |

历史决策明细（2026-09 至 2026-12-16 的逐条理由）保留在 `docs/archive/CONTEXT-项目上下文快照-2026-12-17-治理前.md` 第二节；与 ADR 冲突时以 ADR 与代码为准。