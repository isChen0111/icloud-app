# ADR-0015：依赖治理与自研边界

- 状态：已采纳（2026-12-28；安全依赖升级、Node 26 基线与前端日常补丁已落地，icloudpd 1.37.0 已升级；B1/B2/B3/B6/B7 仍观察/排期，执行进展见评审文档）
- 相关代码：`server/package.json`、`server/package-lock.json`、`web/package.json`、`web/package-lock.json`、`package.json`、`.github/workflows/ci.yml`、`scripts/build-release.ps1`、`server/src/metadata/mp4/`、`server/src/metadata/dateResolver.ts`、`server/src/core/resourceScheduler.ts`、`server/src/core/resources.ts`、`server/src/pipeline/thumbnailScheduler.ts`、`web/src/composables/useLazyImage.ts`、`web/src/composables/gridThumbnailScheduler.ts`、`server/src/icloudpd/progress.ts`、`server/src/icloudpd/downloadActivity.ts`
- 相关文档：评审证据与分级清单见 [项目代码与依赖长期方案评审-2026-12-28.md](../设计/项目代码与依赖长期方案评审-2026-12-28.md)；相关 ADR：ADR-0001（日期口径）、ADR-0005（先测量后优化）、ADR-0010（弹性 QoS 调度）、ADR-0014（资产登记与缩略图解耦）；相关参考：[技术栈与运行环境.md](../参考/技术栈与运行环境.md)、[第三方二进制升级流程.md](../参考/第三方二进制升级流程.md)

## 背景

- `exifr` 停更后与 Node 26 出现兼容事故，说明「依赖是否仍在维护、运行时版本是否一致」不能等到故障后再发现。
- 2026-12-28 安全审计发现后端依赖存在 1 critical / 2 high / 5 moderate 漏洞，集中在生产模式负责静态托管的 `@fastify/static`、`fastify` 及其传递依赖；服务默认监听 `0.0.0.0`，静态资源路径类漏洞真实可达。
- 运行时口径漂移：本机与发布脚本实际使用 Node 26.15.1，CI 使用 Node 22，`server/package.json` 写 `>=22`，`@types/node` 停在 22 线，`THIRD-PARTY-NOTICES.md` 写 Node.js 22.x，CI 缓存路径仍引用旧版 icloudpd。
- 项目保留着多块自研模块，需要明确哪些是承载业务规则或实测性能收益的长期边界，避免后续反复争论「为什么不换成现成库」或无限扩写自研代码。

## 选项

1. **尽量全部换成第三方库**：通用能力省心，但日期业务规则、跨车道资源调度、前后端并发对齐没有可直接替代的库；强行替换会增大依赖体积与回归面。
2. **关键能力全部自研**：控制力最强，但违背优先采用成熟稳定社区方案的原则，也会重复造轮子。
3. **划定边界并建立治理（采纳）**：通用基础设施优先采用活跃、许可证清晰的第三方库；业务规则、已实测的性能关键路径、黑盒适配保留薄自研；同时固定 Node 基线、安全审计与升级纪律。

## 决定

### 1. Node 运行时基线

- 以 **Node 26 LTS** 作为开发、CI、发布与文档的统一基线：同步调整 `engines.node`、`@types/node`、CI 的 `node-version`、`THIRD-PARTY-NOTICES.md` 和 `docs/参考/技术栈与运行环境.md`；发布脚本打包的便携 `node.exe` 版本必须与文档一致。
- 不再保留「CI 测 Node 22、发布包用 Node 26、文档写 Node 22」的口径。若将来确需兼容旧 Node 版本，必须增加双版本 CI 并明确发布包实际版本，而不是只在文档里声明。

### 2. 依赖治理与安全

- 只引入未 archived、近期有维护、许可证在允许清单内且支持当前 Node 基线的依赖；新增/替换依赖需在评审中说明替代方案与许可证。
- 使用官方 npm registry 执行安全审计，纳入发版前检查与月度只读巡检；本机下载镜像不具备 audit 接口时只对审计命令临时指定官方地址，不修改全局配置，不把镜像地址写进 lockfile。
- 补丁/小版本可批量升级；主版本升级单独分支、验证 peer 依赖约束并保留独立回滚点；不盲目执行自动修复。
- `icloudpd`、FFmpeg 等第三方二进制维持固定版本、校验和与文档登记，严格按 [第三方二进制升级流程.md](../参考/第三方二进制升级流程.md) 单独升级；不启用 `--auto-delete` 等越界参数。
- 禁止依赖传递依赖（phantom dependency）：需要某个包的能力时必须显式加入直接依赖并重新评估维护状态与许可证。

### 3. 自研模块边界

以下模块保留自研，各自保留动机注释、对应测试与兜底方案：

| 模块 | 保留理由 | 必须维持的边界 |
|---|---|---|
| `server/src/metadata/mp4/` | 独立 MP4/MOV box 树解析模块（不依赖扫描/DB），覆盖多 meta 与 Apple Keys（UUID/创建日期）、视频轨显示尺寸/旋转/colr、10-bit 无 colr 不确定标记；纯 JS 毫秒级，远低于启动 ffprobe | 解析失败、字段不完整、色彩不确定（colorUncertain）或 L3 抽样不一致时回退 ffprobe；升级 iPhone 新格式时用真实样本全量对照 |
| `server/src/metadata/dateResolver.ts`、`utils/date.ts`、`import/resolveDate.ts` | 拍摄日期判定是业务规则：EXIF 优先级、Offset/SubSec、哨兵过滤、icloudpd 补写识别、视频创建日期、目录/mtime 兜底、实况配对回填与保守合并 | 保持保守合并与「上传时刻禁止补写」等安全规则；不把通用日期库当成业务规则引擎 |
| `server/src/core/resourceScheduler.ts`、`pipeline/thumbnailScheduler.ts`、`core/resources.ts` | 实现 ADR-0010 的统一预算、交互/扫描/后台车道、共享池、非抢占、等待统计、过载降额与库作用域快照 | 调度参数与降额规则继续以 ADR-0010 与实测为准，不因方便移除约束 |
| `web/src/composables/useLazyImage.ts`、`gridThumbnailScheduler.ts` | 懒加载、快速拖动跳过中间请求、取消过期请求、rev 刷新，并与后端并发预算对齐 | 前后端并发口径一致；补充离屏不请求、切换刷新与取消的回归测试 |
| `server/src/icloudpd/progress.ts`、`downloadActivity.ts`、`deleteList.ts` | 对 icloudpd 黑盒日志、临时文件与 `--delete-list` 契约的适配 | 以夹具测试锁住上游输出契约；升级 icloudpd 前先补新告警的护栏 |

- 新增自研前必须写明「标准库/成熟库为何不够」与可测量收益；每季度巡检时复核替代方案、测试覆盖与维护成本。
- 禁止重复实现已有工具（如再写一套日期格式/时区转换、第二个文件遍历调度器）。
- 现有第三方核心栈（Fastify、`@fastify/*`、zod、better-sqlite3、sharp、exiftool-vendored、Vue/Pinia/vue-router、@tanstack/vue-virtual、p-queue 用于文件遍历并发）继续保留并按版本纪律升级；`better-sqlite3` 暂不迁移到 `node:sqlite`。

### 4. 立即行动与后续排期

- **立即处理（独立分支）**：后端安全依赖升级（`@fastify/static`、`fastify` 及补丁依赖），复跑官方 registry 审计归零，完成测试、构建与静态托管手动验收；普通补丁可同分支独立提交。
- **随后（独立分支）**：统一 Node 26 基线及 CI/文档/缓存路径漂移。
- **之后按条件排期**：`icloudpd` 升级必须先给云端清单完整性检查补上新告警识别（列表提前结束改为告警并退出 0 会削弱现有安全闸），再升级二进制；前端工具链大版本（Vite/Vitest/Pinia/vue-router）联动升级；TypeScript 5.9→7 观察；自研模块补测随触碰进行。

## 后果

- **正面**：优先关闭可达的静态托管高危漏洞；消除开发、CI、发布与文档的 Node 口径差；后续依赖引入、升级与自研取舍有统一判据，避免为已明确边界反复争论；保留自研模块的性能与业务收益。
- **代价/约束**：`@fastify/static` 跨主版本与 Node 基线切换各需一次完整回归；放弃 Node 22 官方支持；每月增加一次只读巡检的人工成本；`icloudpd` 1.37.0 升级前需先补完整性护栏，不能直接替换二进制。
- **后续动作**：安全依赖与 Node 基线分别完成后，在对应变更中同步更新 `docs/参考/技术栈与运行环境.md` 与 `THIRD-PARTY-NOTICES.md`；本 ADR 长期有效，被推翻时新增 ADR 并标注 `Supersedes ADR-0015`。