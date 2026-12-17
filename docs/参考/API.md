# HTTP API 速查

> 状态：现行（手动快照，待阶段 2 改为从路由声明/OpenAPI 生成或校验）  
> 最后校验日期：2026-12-17  
> 对应代码范围/提交：main `4fc86ae`  
> 唯一事实源声明：路径、方法、请求体与权限以 `server/src/routes/`、`server/src/http/library-scope.ts` 为准；本文件只做分组速查，字段级细节以代码/类型为准。

## 通用约定

- 所有接口在 `/api` 下，JSON 交互；认证用 cookie 会话。除 `GET /api/session` 与登录/登出等公开动作外，`/api/*` 未登录一律 `401 { error, code: 'UNAUTHENTICATED' }`。
- 失败响应统一 `{ error: 人话, code: 机器码 }`；500 只对外返回「服务器内部错误」，细节进日志。前端按 `code` 分支。
- 读内容必须是该库 owner；写操作必须是 owner 且该库当前挂载（少数登记性写操作例外，规则以 `WRITE_RULES` 为准）；无可见库读内容返回 409 `NO_LIBRARY_SCOPE`（`/api/stats` 例外回零值快照）。
- 跨源请求只放行同源与 Vite 开发服务器（5173），其他 Origin 的非 GET/HEAD 请求返回 403；curl/本地脚本无 Origin 正常放行。
- 视频流/静态资源支持 HTTP Range（206）；缩略图带 ETag 长缓存。

## 接口分组

> 具体参数、返回结构与校验规则以对应路由文件为准；下表用于快速定位。

| 域 | 路由文件 | 主要接口 |
|---|---|---|
| 会话与账号 | `routes/session.ts`、`routes/users.ts` | `GET /api/session`（`{ user, setupRequired }`，未登录 200 非 401）、`POST /api/session/setup`（仅 users 空时创建超管）、`POST /api/session/login`（`force:true` 才接管已有会话，否则 409 `SESSION_ACTIVE`）、`POST /api/session/logout`、`POST /api/session/password`；管理台仅超管：`GET|POST /api/users`、`PATCH|DELETE /api/users/:id`、`GET /api/users/:id/libraries`、`POST /api/users/:id/transfer-libraries` |
| 库管理 | `routes/libraries.ts` | `GET|POST /api/libraries`、`PATCH /api/libraries/:id/active`、`PATCH /api/libraries/:id/config`、`DELETE /api/libraries/:id`、`POST /api/libraries/:id/transfer`（仅超管） |
| 资产与浏览 | `routes/assets.ts`、`routes/search.ts`、`routes/info.ts` | `GET /api/assets`（游标或 offset 分页，支持 source/type 筛选）、`GET /api/assets/:id`、`GET /api/assets/:id/info`、`DELETE /api/assets`（`{ ids, deleteCloud? }`）、`GET /api/search?q=&limit=&offset=&source=&type=` |
| 月份/统计/环境 | `routes/stats.ts`、`routes/env.ts` | `GET /api/dates?source=&type=`、`GET /api/stats`、`GET /api/env`（`{ localAccess }`） |
| 媒体与缓存 | `routes/thumb.ts`、`routes/video.ts`、`routes/thumbCache.ts`、`routes/thumbnail-errors.ts` | `GET /api/thumb/:id?size=grid|detail&rev=&lib=`、`GET /api/video/:id/stream`（Range）、`GET /api/video/:id/poster`、`GET /api/thumb-cache/detail`、`POST /api/thumb-cache/detail/cleanup`、`GET /api/thumbnails/failed`、`POST /api/thumbnails/retry`、`POST /api/thumbnails/ignore` |
| 扫描与任务 | `routes/tasks.ts`（`POST /api/scan` 在资产/扫描路由中） | `POST /api/scan`（强制全量重探）、`POST /api/tasks/cancel-all`（只叫停同步/导入/对齐/迁移，扫描与认证不叫） |
| 重复检测 | `routes/duplicates.ts` | `GET /api/duplicates`、`POST|DELETE /api/duplicates/:id`、`POST|DELETE /api/duplicates/:id/ignore` |
| iCloud 认证与同步 | `routes/auth.ts`、`routes/sync.ts` | `POST /api/auth`、`POST /api/auth/input`、`POST /api/auth/cancel`、`GET /api/auth`；`POST|GET|DELETE /api/library/:id/sync`（仅激活库，全局单任务） |
| 导入与上传 | `routes/import.ts` | `POST /api/libraries/:id/import/scan`（本机迁移，仅回环来源）、`POST /api/libraries/:id/import/upload`（multipart）、`GET|DELETE /api/libraries/:id/import` |
| 云端对齐 | `routes/clouddiff.ts` | `POST|DELETE /api/clouddiff/scan`、`GET /api/clouddiff/state`、`GET /api/clouddiff/items|ids`、`POST /api/clouddiff/apply`（`{ runId, ids }`） |
| 视频迁移 | `routes/migrate.ts` | `GET /api/migrate/candidates`、`POST /api/migrate/precheck|apply`、`DELETE /api/migrate/apply`、`POST /api/migrate/fixups/move`、`GET /api/migrate/state`、`GET /api/migrate/verdicts` |

## 权限与错误码要点

- 常见业务码：`UNAUTHENTICATED`、`NO_LIBRARY_SCOPE`、`SESSION_ACTIVE`、`LIBRARY_IS_MOUNTED`、`USER_HAS_LIBRARIES`、`IMPORT_ASSETS_WILL_BE_LOST`、`INVALID_ARGUMENT`、`NOT_FOUND`、`CONFLICT` 等；具体码以 `core/errors.ts` 与路由抛出点为准。
- 删除资产与云端相关操作的安全链路见 [架构 03 · 同步与多云](../架构/03-同步与多云.md) 与 `docs/adr/0003`。
- 阶段 2 待办：从路由 schema/声明生成或校验本表，避免手工清单与代码漂移；目前未引入 OpenAPI 生成客户端。