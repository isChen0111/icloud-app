# HTTP API 速查

> 状态：现行（由 `npm run docs:check` 校验路由路径完整性）
> 最后校验日期：2026-12-29
> 对应代码范围/提交：main `5b29616`（2026-12-29）
> 唯一事实源声明：路径、方法、请求体与权限以 `server/src/routes/`、`server/src/http/library-scope.ts` 为准；本文件只做分组速查，字段级细节以代码/类型为准。

## 通用约定

- 所有接口在 `/api` 下，JSON 交互；认证用 cookie 会话。除 `GET /api/session` 与登录/登出等公开动作外，`/api/*` 未登录一律 `401 { error, code: 'UNAUTHENTICATED' }`。
- 失败响应统一 `{ error: 人话, code: 机器码 }`；500 只对外返回「服务器内部错误」，细节进日志。前端按 `code` 分支。
- 库上下文显式化：按库请求携带 `lib`（query/路径参数）或依赖浏览器 `plib_lib` cookie 提示，解析优先级：显式参数 > 自己名下的 cookie 提示 > 自己第一个库；读内容必须是该库 owner，写操作必须是该库 owner（不再要求「当前挂载库」）；无可见库读内容返回 409 `NO_LIBRARY_SCOPE`（`/api/stats` 例外回零值快照）。
- 后台并发不是拒绝理由：全局硬件槽位满时任务排队等待（同库互斥冲突仍返回 409，如 `LIBRARY_BUSY`）；删库中该库请求返回 409 `LIBRARY_DELETING`。`GET /api/stats` 的 `resources` 字段下发硬件资源画像与前端缩略图预算，`scheduler` 字段下发实时弹性调度快照（总预算/共享池上限与当前值、三类运行与等待计数、`waitMs` 排队等待统计、自适应上次采样、重型解码与长任务运行等待数；默认不固定交互保留，`interactiveReserved=0`，交互靠最高优先级插队）。
- 跨源请求只放行同源与 Vite 开发服务器（5173），其他 Origin 的非 GET/HEAD 请求返回 403；curl/本地脚本无 Origin 正常放行。
- 视频流/静态资源支持 HTTP Range（206）；缩略图带 ETag 长缓存。

## 接口分组

> 具体参数、返回结构与校验规则以对应路由文件为准；下表用于快速定位。

| 域 | 路由文件 | 主要接口 |
|---|---|---|
| 会话与账号 | `routes/session.ts`、`routes/users.ts` | `GET /api/session`（`{ user, setupRequired }`，未登录 200 非 401）、`POST /api/session/setup`（仅 users 空时创建超管）、`POST /api/session/login`（`force:true` 才接管已有会话，否则 409 `SESSION_ACTIVE`）、`POST /api/session/logout`、`POST /api/session/password`；管理台仅超管：`GET /api/users`、`POST /api/users`、`PATCH /api/users/:id`、`DELETE /api/users/:id`、`GET /api/users/:id/libraries`、`POST /api/users/:id/transfer-libraries` |
| 库管理 | `routes/libraries.ts` | `GET /api/libraries`（不写 cookie、不返回 active）、`POST /api/libraries`（仅创建，不自动切换）、`PATCH /api/libraries/:id/config`、`DELETE /api/libraries/:id`、`POST /api/libraries/:id/transfer`（仅超管）；旧 `PATCH /api/libraries/:id/active` 已移除 |
| 资产与浏览 | `routes/assets.ts`、`routes/search.ts`、`routes/info.ts` | `GET /api/assets`（游标或 offset 分页，支持 source/type 筛选）、`GET /api/assets/:id`、`GET /api/assets/:id/info`、`DELETE /api/assets`（`{ ids, deleteCloud? }`）、`GET /api/search?q=&limit=&offset=&source=&type=` |
| 月份/统计/环境 | `routes/stats.ts`、`routes/env.ts` | `GET /api/dates?source=&type=`、`GET /api/stats`、`GET /api/env`（`{ localAccess }`） |
| 媒体与缓存 | `routes/thumb.ts`、`routes/video.ts`、`routes/thumbCache.ts`、`routes/thumbnail-errors.ts` | `GET /api/thumb/:id?size=grid|detail&rev=&lib=`、`GET /api/video/:id/stream`（Range）、`GET /api/video/:id/poster`、`GET /api/thumb-cache/detail`、`POST /api/thumb-cache/detail/cleanup`、`GET /api/thumbnails/failed`、`POST /api/thumbnails/retry`、`POST /api/thumbnails/ignore` |
| 扫描与任务 | `routes/stats.ts`、`routes/tasks.ts` | `POST /api/scan`（强制全量重探）、`POST /api/tasks/cancel-all`（只叫停同步/导入/对齐/迁移，扫描与认证不叫） |
| 重复检测 | `routes/duplicates.ts` | `GET /api/duplicates`、`GET /api/duplicates/counts`、`POST /api/duplicates/:id`、`DELETE /api/duplicates/:id`、`POST /api/duplicates/:id/ignore`、`DELETE /api/duplicates/:id/ignore` |
| 性能预设 | `routes/performance.ts` | `GET /api/performance`（所有登录用户可读：`{ preset, resources, presets }`）、`PATCH /api/performance`（仅超管，body `{ preset: 'auto' \| 'conservative' \| 'performance' }`，写库并立即作用于后续派发） |
| iCloud 认证与同步 | `routes/auth.ts`、`routes/sync.ts` | `POST /api/auth`、`POST /api/auth/input`、`POST /api/auth/cancel`、`GET /api/auth?libraryId=`（认证会话全局唯一且记住所属库）；`POST /api/library/:id/sync`、`GET /api/library/:id/sync`、`DELETE /api/library/:id/sync`（每库独立同步，同库互斥、跨库排队） |
| 导入与上传 | `routes/import.ts` | `POST /api/libraries/:id/import/scan`（本机迁移，仅回环来源）、`POST /api/libraries/:id/import/upload`（multipart）、`GET /api/libraries/:id/import`、`DELETE /api/libraries/:id/import` |
| 云端对齐 | `routes/clouddiff.ts` | `POST /api/clouddiff/scan`、`DELETE /api/clouddiff/scan`、`GET /api/clouddiff/state`、`GET /api/clouddiff/items`、`GET /api/clouddiff/ids`、`POST /api/clouddiff/apply`（`{ runId, ids }`） |
| 视频迁移 | `routes/migrate.ts` | `GET /api/migrate/candidates`、`POST /api/migrate/precheck`、`POST /api/migrate/apply`、`DELETE /api/migrate/apply`、`POST /api/migrate/fixups/move`、`GET /api/migrate/state`、`GET /api/migrate/verdicts` |

## 权限与错误码要点

- 常见业务码：`UNAUTHENTICATED`、`NO_LIBRARY_SCOPE`、`SESSION_ACTIVE`、`LIBRARY_BUSY`、`LIBRARY_DELETING`、`LIBRARY_MANAGED_ONLY`、`USER_HAS_LIBRARIES`、`IMPORT_ASSETS_WILL_BE_LOST`、`INVALID_ARGUMENT`、`NOT_FOUND`、`CONFLICT` 等；旧 `LIBRARY_IS_MOUNTED`/`LIBRARY_NOT_MOUNTED` 随全局挂载模型移除；具体码以 `core/errors.ts` 与路由抛出点为准。
- 删除资产与云端相关操作的安全链路见 [架构 03 · 同步与多云](../架构/03-同步与多云.md) 与 `docs/adr/0003`。`DELETE /api/assets` 含云端删除时，后端调用 icloudpd 最长 10 分钟，前端超时放宽到 11 分钟（`web/src/api/http.ts`）；等待超过 30 秒前端会原地提示可能正在触发 icloudpd 全库重扫，关闭页面不会中断后台删除但会错过完成通知。
## 校验

- `npm run docs:check` 会解析 `server/src/routes/*.ts` 的路由声明并核对本文件是否覆盖全部路径；新增/删除路由时必须同步更新本表。
- 目前未引入 OpenAPI 生成客户端；字段级请求/响应以路由代码与类型为准。