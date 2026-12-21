# ADR-0011：统一默认数据根为 `<项目根>/data`

- 状态：已采纳（2026-12-21）
- 相关代码：`server/src/core/dataRoot.ts`、`server/src/core/dataRootMigration.ts`、`server/src/scripts/migrateDataRoot.ts`、`scripts/release/run-server.ps1`
- 相关文档：`docs/参考/技术栈与运行环境.md`、`docs/参考/配置与环境变量.md`、`docs/使用指南.md`
- 取代：ADR-0006 中「无 `data-dir.txt` 时沿用仓库内旧默认 `PhotoLib/` + `server/cache/`」的布局部分

## 背景

ADR-0006 引入 `data-dir.txt` 后，显式配置数据目录时照片、缓存与日志同级位于 `<数据根>/` 下；但源码默认布局仍是历史遗留的项目根 `PhotoLib/` 与 `server/cache/`，两棵树不同级，备份与目录观感不一致。用户要求统一默认布局，并让绿色包在无 `data-dir.txt` 时的日志兜底也与数据根结构一致。

## 选项

1. 默认数据根 = 项目根（`<项目根>/PhotoLib` + `<项目根>/cache`）：只需移动 cache，迁移风险最低，但项目根下多一个通用 `cache/` 目录，源码目录与数据目录混杂。
2. 默认数据根 = `<项目根>/data`（`data/PhotoLib`、`data/cache`、`data/logs`）：项目根只多一个 `data/`，与显式数据根结构完全一致，日志也有明确归属；代价是要移动旧照片目录并改写 `meta.db` 绝对路径。
3. 保持旧默认不变，要求用户自己写 `data-dir.txt`：没有解决默认观感不一致，不采用。

## 决定

- 采用选项 2：无 `data-dir.txt` 时默认数据根为 `<项目根>/data`；有 `data-dir.txt` 时保持该文件指定路径不变。两种来源统一为 `<数据根>/{PhotoLib,cache,logs}`，`logs/` 与 `cache/`、`PhotoLib/` 同级（绿色包启动器落盘，未配置时兜底 `<程序根>/data/logs`）。
- 提供一次性迁移 CLI `npm --prefix server run migrate:data-root -- --dry-run | --yes`（需先 `npm run build`，先停后端）：
  - 同卷移动 `PhotoLib/` 与 `server/cache/` 到 `data/`；
  - 用 `VACUUM INTO` 备份 `meta.db` 到 `cache/_bak/data-root-migration-<时间戳>/meta.db`；
  - 事务改写 `libraries` 表 `library_root` / `cache_dir` / `cookie_dir` 的旧默认前缀，外部路径保持不变；
  - 校验迁移前后文件数/字节数一致，失败自动改名回滚并恢复 `meta.db`。
- 启动守卫：未配置 `data-dir.txt`、新 `data/cache/meta.db` 不存在且仍检测到旧布局时直接中止并提示迁移命令，避免在空 `data/` 里新建空注册表让用户误以为库丢失。
- 不修改 `meta.db` 表结构，不自动在启动时搬目录。

## 后果

- 源码默认、显式数据根、绿色包未配置兜底三者的目录结构一致，备份/搬家/清理只需针对一个数据根。
- 旧开发环境升级后必须先执行迁移；真实数据移动属于 L2 操作，迁移前停后端并保留 `cache/_bak` 备份直到页面验收。
- `server/src/db/libraries.ts` 建库路径继续从 `dataRoot.photoLibDir` / `config.metaDbPath` 派生，无需额外分支；新增持久化文件必须落在数据根下。