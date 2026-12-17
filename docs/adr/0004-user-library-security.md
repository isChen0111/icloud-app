# ADR-0004：用户与库权限边界

- 状态：已采纳；**部分被 ADR-0007 取代（2026-12-17 多库独立运行时）**：单活跃库/全局挂载、`mountedLibraryPaths()`、写操作要求「当前挂载库」以及激活库删除/转移限制均已移除，写入只需该库 owner；账号模型、库归属、单会话、权限表、无库级共享继续有效（2026-12-18 校验）
- 相关代码：`server/src/http/session.ts`、`server/src/http/library-scope.ts`、`server/src/core/libraryRuntime.ts`、`server/src/db/metaMigrations.ts`（v8）
- 相关文档：`docs/archive/用户与权限模型-方案-2026-12-14.md`、`docs/archive/用户系统-去本机化与术语-方案-2026-12-14.md`

## 背景

早期本地应用没有登录、所有设备直连；功能增多后出现全局可变 config 与任务单例跨库串台风险。需要既能家庭局域网多人使用，又不把权限模型做成无人维护的半成品；用户明确「单设备单会话就行，不用手机看这个」「库共享现有用户体系不满足，不做」。

## 选项

1. 保持本机免登录 / 引导期临时超管，只对远程加限制：口令在本机永远不被验证，且派生多套临时状态机。
2. 多会话 + 设备列表/踢下线 + 库级共享：需要更复杂的权限模型，用户明确不需要。
3. 一人一库视角收敛为：库有唯一 owner、全库唯一超管、每账号单会话（换设备需接管确认）；读=归属人，写=归属人且该库当前挂载；首启创建管理员并自设密码；无默认口令、无本机免登录。
4. 写操作守卫在 `onRequest` 路径规则表默认拒绝，而不是各 handler 手写检查。

## 决定

- 账号模型：`users.is_super` + 部分唯一索引保证全库唯一超管；`sessions UNIQUE(user_id)` 单会话；删除 `library_members`，`libraries.owner_user_id` NOT NULL，一个库只有一个归属人；库名唯一约束按 owner 维度。
- 会话：所有设备一律账号密码登录；无公开默认口令，首启 `POST /api/session/setup` 在 `users` 为空时可创建管理员并自设密码（仅本机/可信网络，Origin 同站校验）；换设备登录回 409 `SESSION_ACTIVE` 带设备与最近活动信息，`force:true` 才接管；超管忘口令走 `npm run admin:reset` 离线后路。
- 权限：读内容 = 必须是该库归属人；写 = 必须是该库 owner 且 `mountedLibraryPaths()` 是当前挂载库（否则 409 让前端先切库）；超管只到聚合管理视图，不代进别人的库、不改别人的内容权限；`PATCH /api/libraries/:id/config` 不要求挂载但仍要求归属/超管。
- 请求作用域用 `AsyncLocalStorage`（`libraryPaths()`），后台判断挂载用 `mountedLibraryPaths()`；长任务整轮 `runWithLibrary(lib, …)` 钉住库，写前复核仍属本轮库。
- 写操作走 `onRequest` 路径规则表默认拒绝；审计挂 `onResponse`，存储用户名/库名快照、写失败只 warn；统一错误契约 `{ error, code }`，500 只对外说服务器内部错误。
- 不做库级共享、不做登录失败限流（可信网络自用，公网走 WireGuard/Tailscale）、不暴露公开默认密码；删除库只允许归属人或超管，激活库/正在扫描/任务占用有护栏。

## 后果

- 所有设备（含本机浏览器）都走登录门禁，口令机制在本机也真实生效；不再有「引导期」五处分支。
- 权限失败方向是拒绝：未登记 `/api/*` 读默认按 owner 规则，写规则新增路由自动受保护。
- 家庭局域网多用户可用；库共享与更细粒度协作需独立功能与权限模型，不在首版。