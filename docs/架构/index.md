# 00 · 架构总览

> 状态：现行  
> 最后校验日期：2026-12-29
> 对应代码范围/提交：main `5b29616`（2026-12-29）  
> 唯一事实源声明：本目录是系统架构的唯一事实源；长期决策见 `docs/adr/`，运行环境/配置见 `docs/参考/`，踩坑与分析细节见 `docs/参考/踩坑与实测.md` 与归档设计文档。schema/路由/环境变量默认值以代码为准，本目录不复述清单。

## 读法

本目录把原单页架构 HTML 拆成 5 篇，每篇只讲一类职责；原单页 HTML 已清理（git 历史可查），现行口径以本目录与代码为准。

| 篇 | 回答什么 |
|---|---|
| 00 总览（本篇） | 系统边界、分层、请求链路、跨模块不变量、文档入口 |
| [01 后端与数据](./01-后端与数据.md) | 运行时与连接池、两库 schema 概要、扫描/清单/事务、任务与错误契约、搜索 |
| [02 媒体处理](./02-媒体处理.md) | 元数据与日期、缩略图/详情缓存、视频流、导入/上传、实况与重复检测 |
| [03 同步与多云](./03-同步与多云.md) | 多库/权限/审计、icloudpd 同步、云端对齐、视频迁移与照片墙/详情页删云端 |
| [04 前端](./04-前端.md) | 虚拟滚动网格、图片加载与调度、详情/实况/视频、搜索、显示偏好与测试 |

## 产品边界

一句话：**把 iCloud 装不下的照片和视频搬回自己的硬盘，并可以通过照片墙浏览它们。** 完整定位与不做边界见 `docs/产品定位.md`、`docs/参考/不做清单与产品边界.md`。

三层能力的代价不对等，架构因此不对称：

1. **备份**（同步进库的 `icloud/`）：作为删云端前的本机副本，宁可慢不可漏。
2. **减容**（云端对齐清本地残留、视频迁移删云端并搬本地、照片墙/详情页按需同时删云端）：动真实文件或云端，每一步先校验/留证再动手；主动写云端只有两条受控路径（视频迁移、照片墙/详情页「同时从云端删除」），见 `docs/adr/0003`。
3. **浏览**（本地照片墙/详情/实况/视频）：只读本地，断网可用；虚拟滚动 + 按需缩略图。

## 系统全貌

前后端分离的单机应用：**Node.js 后端**负责扫描、入库、缩略图/视频流水线、权限/任务与静态资源托管；**Vue 3 前端**负责虚拟滚动网格、详情轮播、实况与视频播放。唯一外部依赖是 iCloud 本身（经 icloudpd 黑盒进程）。

```
┌──────────────── 浏览器（Vue 3 + Vite 构建产物）────────────────┐
│ 照片墙虚拟滚动 · 详情/实况/视频 · 搜索 · 设置中心 · 登录       │
│ Pinia stores（assets/search/selection/tasks/preferences/toast/filter）│
└───────────────────────────┬───────────────────────────────────┘
                            │ HTTP / JSON + cookie（/api/*）
┌───────────────────────────▼───────────────────────────────────┐
│ Fastify 5 契约层                                              │
│ Origin/CSRF 检查 → 统一错误/校验 → 认人(session) → 库作用域与 │
│ 权限矩阵 → 审计(onResponse) → 路由                             │
├───────────────────────────────────────────────────────────────┤
│ 领域层                                                        │
│ scanner（经 facade 暴露能力）· import · icloudpd · clouddiff  │
│ migrate · assets · libraries · media · pipeline · metadata     │
│ search · jobs（任务总线/互斥守卫，只读各领域 state）· cancelAll│
├───────────────────────────────────────────────────────────────┤
│ 数据层                                                        │
│ meta.db（用户/会话/库/审计/迁移账本）                         │
│ cache/lib<id>/library.db（资产/FTS/清单/迁移账本）            │
│ 磁盘：PhotoLib/lib<id>/{icloud,import} + thumbs + 台账/报告    │
└───────────────────────────────────────────────────────────────┘
```

**核心原则**：把计算提前到入库阶段（一次扫描生成元数据，缩略图按需/后台预热）；渲染交给前端虚拟化（只挂视口附近节点）；传输降为零（本地磁盘 + Range）。安全与删除单独一层：写操作统一过权限矩阵，凡动云端原件前必须先过本机变更检测（见 `docs/adr/0003`）。

**后端分层与依赖方向（2026-12-28 收口）**：

- 业务层（import / icloudpd / clouddiff / migrate / assets / libraries / routes）使用扫描、监听、单条删除与删库扫描清理时只经 `scanner/facade.ts`；`core/layerBoundaries.test.ts` 静态守卫禁止 `scanner/` 之外的非测试代码直接 import `scanner/index.ts`、`scanner/reconcile.ts`、`scanner/watcher.ts`、`scanner/registrationPump.ts`。
- 云端删除适配统一在 `icloudpd/cloudDelete.ts`、`deleteList.ts`、`deleteArgs.ts`（不在 `migrate/`），禁止反向依赖业务模块；跨业务共享小能力在 `core/fsOps.ts`、`media/livePair.ts`、`db/duplicateMarks.ts`、`utils/date.ts`。
- 启动/删除/登录互斥判定集中经 `core/jobs.ts`：`assertCanStart()`（import / sync / clouddiff / migrate 预检）、`assertIdle()`（删除/转移/删照片/迁移执行与补搬）、`authStartConflict()`（登录启动 vs 云端对齐/同步）、`jobStateToken()`（库计数缓存）；同库 `sync`/`import`/`migrate`/`clouddiff` 由 `core/libraryOperationLease.ts` 单写者租约最终兜底。路由不再手写状态检查。
- 依赖方向守卫还覆盖：`media` 不依赖业务或 `scanner`；`migrate` 不依赖 `assets`/`import`/`clouddiff`/`libraries`/`routes`；`icloudpd/sync` 不依赖其他业务；`assets/dto` 保持纯转换；`libraries/deleteFlow.ts` 清理其他领域状态只允许经各自 `index.ts` 公开入口。第四批剩余项（删库清理入口、`stores/tasks.ts` 与照片墙刷新解耦、五个前端大组件拆分）已实施并验收合并（2026-12-29），详见 `docs/设计/业务与技术能力分层-待办.md`。

## 请求生命周期

后端启动顺序见 `server/src/index.ts`，要点：

1. `backupMetaDbOncePerDay()` 必须早于 `getMetaDb()`（迁移前先备份）。
2. 初始化/升级 `meta.db`（当前 v12：v9 已移除全局 `active` 列，v10 新增的 `pause_watcher_during_transfer` 历史列已由 v12 删除，v11 新增机器级 `app_settings` 存性能预设），引导超管（无用户时留待首启设置页创建）。**启动时不再选择/挂载某个库**：不打开任何 `library.db`、不启动任何 watcher 或扫描。
3. 建 Fastify 实例，**先注册**错误契约、输入校验、session、库作用域、库生命周期钩子、审计钩子，**再注册**业务路由（Fastify 钩子只作用于其后注册的路由）。
4. 托管 `web/dist`（存在时）并监听端口。
5. 每个库在**首次收到该库 owner 的请求**时由 `core/libraryLifecycle.ts` 懒初始化：建目录、开 `library.db`、清理该库残留临时文件、启动该库 watcher、触发一次允许走无变化快速通道的启动扫描。注册顺序和清理动作按库隔离，异常不会把库标成已激活。
6. 启动自检与进程收尾（ffmpeg 探活、全局详情缓存回收定时器；`shutdown.ts` 逐个已激活库在其作用域内取消任务、停 watcher、停缩略图队列，再关 exiftool/认证/HTTP/数据库）。

一次 `/api/*` 请求的契约链路：

1. **Origin / CSRF**：无 Origin 的脚本/curl 放行；有 Origin 仅放行同源或 Vite 5173；非 GET/HEAD 跨站 403。
2. **错误与校验**：失败统一 `{ error, code }`；500 只对外说内部错误；声明 schema 的路由用 zod 先校验。
3. **认人**：cookie → 会话 → 用户；除 session 的公开动作外 `/api/*` 一律要求登录（401 `UNAUTHENTICATED`）。
4. **放行与库作用域**：一次解析同时得到「哪个库 + 能否读写」：显式 `lib`/路径参数 > 自己的 `plib_lib` cookie 提示 > 自己名下的第一个库；校验归属后用 `AsyncLocalStorage`（`runWithLibrary`）绑到本次请求。库作用域只决定本次请求读写哪个库，**不再有全局激活库/挂载库**；写操作要求 owner（超管对他人的库只读元信息），未知写路径默认按 owner-only 处理。
5. **审计**：与写权限共用规则表，`onResponse` 落库（拒绝的写也留痕）。
6. **路由/领域模块**：通过 `libraryPaths()` / `getDb()` 取本次作用域内的库路径和连接；后台长任务和队列条目入队时捕获 `LibraryPaths`，执行时显式 `runWithLibrary` 绑定，不依赖请求上下文被隐式继承。

## 跨模块不变量

这些约束被多处代码依赖，改任一模块前先确认：

- **库路径唯一事实源**：读路径只用 `libraryPaths()`（作用域内取 ALS；无作用域一律抛 `LIBRARY_SCOPE_MISSING`，没有任何默认路径/测试回退）；显式从库行派生用 `libraryPathsOf(lib)`；请求级绑定只用 `runWithLibrary(paths, fn)`。`libraryRuntime.ts` 不再提供全局切换/挂载函数，也不感知测试环境。
- **每库独立运行时**：数据库连接、watcher 会话、扫描链、同步/导入/云端对齐/迁移状态、缩略图账本、认证会话归属都按 `libraryId` 分片（`scopedState`/Map）；同库内部互斥，不同库互不拒绝（全局硬件槽位只排队、不拒绝任务）。切库是**纯前端视图切换**，不停止服务端任务、不清队列、不关别库连接。
- **连接按库池化、每次属性访问解析**：`getDb()` 是稳定 Proxy，路由注册时拿到的引用仍指向本次请求/任务的库；statement 只在函数内 prepare，不能跨连接缓存。删库只关闭该库连接（`closeDbFor`）。
- **两棵树语义分离**：`icloud/` 跟云端走，对齐只清它；`import/` 不跟云端走，对齐不碰它。没有任何跨树自动清理。
- **删除资产行只经 `deleteAssetById`**：同事务处理 FTS、缩略图、清单与 `dup_of` 引用；裸 `DELETE FROM assets` 被 `scripts/check.sh` 守卫拦截。
- **删云端前有本机变更检测**：文件存在 + size + mtime 匹配（不是内容哈希）；两条受控路径之外禁止 `--delete-list` 等参数。
- **扫描删除对账保守**：遍历完整、无 `SCAN_LIMIT`、无空库可疑、配对完成才清理孤儿；扫描不可取消（半轮状态会破坏下一轮对账依据）。
- **迁移账本与基线折叠**：`schema_migrations` 已落账的历史版本与旧迁移体不改；当前 `meta.db` 以 v14 基线折叠 v1~v13（最低兼容 v11），`library.db` 以 v11 基线折叠 v1~v10（最低兼容 v10），全新库与兼容旧库最终 schema 必须一致；低于最低兼容版本或无账本的旧库拒绝启动；`meta.db` 每日 `VACUUM INTO` 备份（见 ADR-0016）。
- **时间口径统一**：排序用 `taken_at_utc`，显示与按月分组用 `taken_at_local` + `tz_offset_minutes`；旧 `date_taken` 兼容已移除（`docs/adr/0001`）。
- **状态与刷新**：轮询是唯一状态源；前端轮询当前选中的库（`?lib=`），只认每库持久化 `dataVersion` 的真实数据变更（见 ADR-0008）——无变化扫描（仅 `runId` 递增）不刷新照片墙，切库后的无变化检查不二次刷新；重复标记、非扫描态删除与迁移改行同样推进版本并触发合并刷新（保留已有页、只刷新可视页，缩略图完成不触发列表刷新，见 ADR-0014）。
- **全局资源调度**：`core/resources.ts` 启动时按 CPU/内存自动生成资源画像，统一推导总计算预算/共享弹性池上下界、sharp 单图线程、ffmpeg 线程、重型解码并发、扫描并发、长任务槽位与前端缩略图并发；默认不固定保留交互额度（交互靠最高优先级插队，后台/扫描可用满共享池，预留动态保留升级能力）。机器级性能预设 `auto` / `conservative` / `performance` 存 `meta.db` 的 `app_settings`，在「设置中心 › 应用 › 性能与资源」切换并即时作用于后续派发（ADR-0010）。过载时只调共享池（快降慢升防抖恢复），不抢占运行中任务，任务排队而非拒绝；自适应与排队等待统计经 `/api/stats.scheduler` 暴露。
- **删库独占与新增资源纪律**：删库先校验目标库当前无在跑任务（否则 409），再置删除中标记（该库后续请求 409 `LIBRARY_DELETING`），停 watcher、取消该库任务、等在途缩略图结束、关连接、清该库内存态后删除；不影响其他库。新增按库状态/队列/外部进程时，清理函数必须以 `dispose<X>(libraryId)` 导出并接入 `libraries/deleteFlow.ts`，忙碌判断同步登记到 `core/jobs.ts` 的 `BUSY` 表；`libraries/deleteFlow.guard.test.ts` 会扫描全部 `dispose*(libraryId)` 导出，漏接测试直接失败。

## 多库运行时与资源调度的已知边界和风险

以下为当前实现的已知边界（对应 `docs/adr/0007`），改相关模块前先确认；这些不等于已发生的缺陷，但评估优化/新功能时必须纳入影响分析。

- **共享池 + 独立安全阀，没有跨子系统的全局总资源闸**：扫描与后台缩略图共用弹性共享池，但重型解码（sharp / ffmpeg 独立上限）、后台长任务槽位、导入/同步磁盘写、SQLite 查询仍可同时运行且不在同一总闸下；低配机器上组合负载仍可能吃满 CPU、磁盘或内存。运行中自适应只调共享池容量，不调重型解码、长任务、扫描或导入/同步并发。
- **交互优先只保护缩略图队列位置**：视频流、数据库查询、其他 API 与后台任务仍共享事件循环、磁盘和 SQLite；自动 / 性能档默认无固定交互保留，总计算预算（如 6 核 medium 的 4 格）全被后台占满时，新视口请求需要等当前一个任务自然结束；保守档共享池上限比总预算少 1 格，固定留 1 个空位给交互；多个浏览器同时浏览时各自前端并发限制相加也可能超过后端总预算，交互任务之间仍需排队。
- **自适应的边界**：硬件画像只在启动时探测一次，运行中不重新探测硬件；共享池并发最低降为 1；降载不抢占已在运行的任务，只影响后续派发（单任务有超时上限，但长任务仍会占用槽位一段时间）；当前只调共享池容量，尚未做按交互活跃度动态保留或多用户公平调度。事件循环延迟直方图使用 10ms 采样精度（避免 Windows 20ms 采样桶把空闲基线抬到约 32ms、卡住恢复），启动后跳过首个采样窗口以丢弃初始化尖刺；空闲时按连续健康采样与冷却逐档回升。
- **懒初始化的可见性边界**：库只在进程内首次收到其 owner 请求时才初始化并启动 watcher 与启动对账；服务重启后未被访问的库不会实时监听或自动补扫，直到下次打开才补。删库/转移/改配置等管理类请求刻意不触发懒初始化。
- **连接池与多库资源成本**：`core/runtime-pool.ts` 最多保留 6 个 SQLite 连接（LRU 淘汰），每个已初始化库还持有 watcher、状态对象与文件句柄；家庭少量库没问题，但不是无限扩展。`prepare()` 的 statement 不能跨请求缓存，因为连接淘汰后会关闭。
- **作用域纪律与严格模式**：`libraryPaths()` 只读 AsyncLocalStorage 作用域；无作用域一律抛 `LIBRARY_SCOPE_MISSING`（2026-12-18 起），生产源码中没有任何默认路径、`NODE_TEST_CONTEXT` 分支或 fallback。测试专用辅助在 `server/src/test-utils/libraryScope.ts`（`tsconfig.build` 已排除，不进生产构建）：单测通过 `testInLibrary()` 把整条用例包进 `runWithLibrary()` 测试作用域。CLI 等无请求入口必须显式 `libraryPathsOf(lib)` 加 `runWithLibrary`；新增后台任务/定时器仍需绑定所属库，否则会立即报错。
- **全局公平性与排队**：扫描槽位和 `taskSlots` 等全局槽位是 FIFO，不按用户或库做配额；一个大导入或同步可以长期占用唯一槽位，其他库任务排队。设计目标是「慢但不拒绝」，不是严格公平调度。
- **删库清理是持续维护项**：新增按库状态、队列或外部进程时，必须按 `dispose<X>(libraryId)` 命名并同步接入 `libraries/deleteFlow.ts`（取消、等待在途任务、dispose）及 `core/jobs.ts` 的忙碌守卫，否则会留下状态残留或删目录竞态；`libraries/deleteFlow.guard.test.ts` 对 `dispose*(libraryId)` 导出和关键步骤做了静态守卫。
- **启动方式与线程池**：`UV_THREADPOOL_SIZE` 必须在 Node 启动前设置；`server/scripts/run.mjs` 与离线包 `scripts/release/run-server.ps1` 都已按「外部环境变量 > `server/.env` > 按可用核数推导 `clamp(max(4, 核数 × 2), 4, 16)`」注入并在日志中输出实际值。自定义部署（Docker/systemd/自建脚本）若直接执行入口文件，仍需显式设置该变量或经 `run.mjs` 启动，否则会退回默认值 4，导致资源画像与实际 libuv 线程池不一致。源码入口的 `dev` 由 `tsx watch src/index.ts` 启动（仅开发用）；`start` / `scan` / `admin:reset` 只运行 `npm run build` 生成的 `server/dist` 产物，构建产物缺失时直接报错提示先构建。
- **认证仍是全局单例**：iCloud 认证固定占用本机 8080 端口，同一时刻全局只允许一条认证会话（记录所属库）；这是外部进程的真实资源冲突，不能按库并行化。

## 全局安全边界

- 单机/家庭局域网模型：**没有 HTTPS、没有登录失败限流**；不要映射公网，外网访问走 WireGuard/Tailscale。
- 一个部署唯一超管；一个库唯一 owner；无库级共享；超管只到聚合视图与登记性操作，不代进别人的库。
- 所有设备（含运行后端这台）一律账号密码登录；首启由用户在页面创建管理员自设密码，无公开默认口令。
- 完整权限/会话细节见 [03 同步与多云](./03-同步与多云.md)，决策依据见 `docs/adr/0004`。

## 文档与代码地图

| 想知道 | 去哪看 |
|---|---|
| 当前分支/下一步/未提交改动 | `docs/CONTEXT-项目上下文快照.md` |
| 长期决策（日期/扫描/删除/权限/性能/数据根） | `docs/adr/` |
| 环境、数据根、命令、技术栈 | `docs/参考/技术栈与运行环境.md`、`AGENTS.md` |
| 配置与环境变量 | `docs/参考/配置与环境变量.md`、`server/.env.example`、`server/src/config.ts` |
| HTTP API | `docs/参考/API.md`、`server/src/routes/` |
| 踩坑/黑盒行为/实测 | `docs/参考/踩坑与实测.md` |
| 历史过程文档 | `docs/archive/`（只读；过期项按 `docs/README.md` 归档约定清理） |

开发闸门 `scripts/check.sh`：Prettier 检查 → 文档校验 → 三条 grep 守卫（HTTP 出站口/组件只经 client/删资产行唯一入口）→ 后端 typecheck + build + 全量测试 → 前端 vue-tsc + vitest → 前端 build；推送到 GitHub 或 PR 后由 `.github/workflows/ci.yml` 在 `windows-latest` 上自动跑同一脚本。`vue-tsc` 不解析模板表达式，构建步骤不可省；测试数量不写进文档，以命令输出为准。