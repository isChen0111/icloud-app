/**
 * 库路由的入参 schema（阶段 3-7 从 routes/libraries.ts 抽出）
 *
 * 只有形状校验；业务规则仍在 `validateLibraryName` / `updateLibraryConfig` 里，
 * 这里借用它们的文案，避免同一句话写三遍还各不相同。
 */
import { z } from '../core/validation.js'
import { validateLibraryName } from '../db/libraries.js'

/**
 * 建库入参（阶段 2-3）。
 *
 * `name` 声明成 optional 是为了**保住原有文案**：改造前 `body?.name ?? ''` 再交给
 * `validateLibraryName`，所以「不传 name」与「传空串」都是「库名不能为空」。
 * 规则本身仍然只有 `validateLibraryName` 一处实现（它有自己的回归测试，
 * 见 db/libraries.test.ts 的 /g 状态性用例），这里只做形状 + 借用它的消息。
 */
export const createLibraryBody = z
  .object({ name: z.string({ message: '库名不能为空' }).optional() })
  .superRefine((body, ctx) => {
    const error = validateLibraryName(body.name ?? '')
    if (error) ctx.addIssue({ code: 'custom', message: error, path: ['name'] })
  })

/**
 * 同步参数入参：只做**形状**校验，量值口径保持原样。
 *
 * - `detailCacheDays` 保持改造前的强校验（不小于 0），文案照旧；
 * - `untilFound` / `recentLimit` 只要求是数字：改造前它们由 `updateLibraryConfig`
 *   夹取（`max(1, …)` / `max(0, …)`），这里一旦改成 400，用户把输入框清空（0）
 *   就会从「自动纠正」变成「报错」，属于顺手改行为。
 */
export const libraryConfigBody = z.object({
  untilFound: z.coerce.number({ message: 'untilFound 必须是数字' }).optional(),
  recentLimit: z.coerce.number({ message: 'recentLimit 必须是数字' }).optional(),
  detailCacheDays: z.coerce
    .number({ message: 'detailCacheDays 必须是不小于 0 的整数（0 = 永不自动清理）' })
    .int('detailCacheDays 必须是不小于 0 的整数（0 = 永不自动清理）')
    .min(0, 'detailCacheDays 必须是不小于 0 的整数（0 = 永不自动清理）')
    .optional(),
  pauseWatcherDuringTransfer: z.boolean({ message: 'pauseWatcherDuringTransfer 必须是布尔值' }).optional(),
})
