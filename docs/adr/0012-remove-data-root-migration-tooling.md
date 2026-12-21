# ADR-0012：移除一次性数据根迁移工具与旧布局启动守卫

- 状态：已采纳（2026-12-22）
- 相关代码：`server/src/core/dataRoot.ts`、`server/src/index.ts`、`server/scripts/run.mjs`、`server/package.json`
- 相关文档：`README.md`、`AGENTS.md`、`docs/使用指南.md`、`docs/参考/技术栈与运行环境.md`、`docs/参考/配置与环境变量.md`
- 取代：ADR-0011 中「提供一次性迁移 CLI」与「启动旧布局守卫」部分（默认数据根为 `<项目根>/data` 的决定继续有效）

## 背景

ADR-0011 引入统一默认数据根 `<项目根>/data` 时，同时提供了一次性迁移 CLI `migrate:data-root` 与旧布局启动守卫，用于把历史项目的 `PhotoLib/` + `server/cache/` 搬到 `data/` 并防止误建空注册表。2026-12-22 本机真实数据已迁移完成、页面验收正常，迁移临时备份已清理；项目只维护当前这一份部署，不再有旧布局实例需要升级。迁移模块、测试、npm 脚本与启动守卫因此成为一次性死代码，且守卫的错误提示引用已不再需要的命令，增加维护面。

## 选项

1. 全部保留：不影响运行，但留下约 600 行不再触发的迁移/守卫代码与文档指引，后续维护者需要判断它是否仍有效。
2. 只删 `server/package.json` 的 `migrate:data-root`：会留下无人调用的迁移模块与测试，且启动守卫仍提示不存在的命令，状态自相矛盾。
3. 完整移除一次性迁移能力：删除迁移 CLI、迁移模块与测试、旧布局检测辅助函数、启动守卫及对应 npm/运行模式入口，同步文档；保留默认数据根、`data-dir.txt` 与日志目录结构。

## 决定

- 采用选项 3：
  - 删除 `server/src/scripts/migrateDataRoot.ts`、`server/src/core/dataRootMigration.ts`、`server/src/core/dataRootMigration.test.ts`；
  - 删除 `server/package.json` 的 `migrate:data-root`、`server/scripts/run.mjs` 的对应模式；
  - 删除 `server/src/index.ts` 的 `assertDefaultDataRootReady()` 启动守卫；
  - 从 `server/src/core/dataRoot.ts` 删除 `LegacyDefaultPaths`、`legacyDefaultPaths()`、`detectLegacyDefaultData()`，保留 `resolveDataRoot()` 与 `<项目根>/data` 默认值。
- 不修改 ADR-0011 正文（历史决策记录保留），由本 ADR 标注被取代的部分；`docs/adr/README.md` 同步索引说明。

## 后果

- 现有 `data/{PhotoLib,cache}` 数据、`meta.db` 路径、`data-dir.txt` 外置逻辑与 `logs/` 目录结构均不受影响；无 schema、接口、前端改动。
- 启动时不再检查旧版 `PhotoLib/` 或 `server/cache/` 残留；若目录中意外出现旧布局，服务会按新默认数据根运行，不会中止启动。
- 后续全新源码部署或绿色包默认数据根仍统一为 `<程序根>/data`；旧版本项目如需迁移，需先切回包含迁移脚本的历史提交处理。