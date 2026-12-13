/**
 * API 客户端门面。
 *
 * 改造前这里是 652 行的单文件，45 个接口按「写的时候先后顺序」堆在一起：资产、
 * 缩略图、库、认证、同步、导入、对齐、迁移、缓存治理交替出现，找一个接口要靠
 * 编辑器搜索。拆成按域分的 9 个文件后，**调用方一行都不用改**——这个文件只做
 * 转出，`import { fetchAssets } from '../api/client'` 仍然成立。
 *
 * 为什么保留这个门面而不是让调用方直接引 `api/assets`：
 *   1. 组件的 import 语句表达的是「我要用后端的某个能力」，域文件是实现细节。
 *      前端 30 多处调用点没必要跟着后端的分域走。
 *   2. 将来若要换成 OpenAPI 生成的客户端，替换范围只有这里和域文件，
 *      不会波及组件。
 *
 * 新增接口：写进对应的域文件，这里 `export *` 会自动带上，不用回来改。
 * 只有「该接口属于哪个域说不清」时才需要在这里补一行显式 re-export，
 * 那通常说明域划分该调整了。
 */

export * from './http.js'
export * from './assets.js'
export * from './media.js'
export * from './libraries.js'
export * from './auth.js'
export * from './sync.js'
export * from './importApi.js'
export * from './clouddiff.js'
export * from './migrate.js'
export * from './sys.js'
export * from './tasks.js'
export * from './session.js'
export * from './users.js'
export * from './duplicates.js'
