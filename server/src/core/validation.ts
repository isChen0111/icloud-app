/**
 * 输入校验基建（阶段 2-3）
 *
 * 为什么上 zod（决策 A-2'）：改造前每个路由自己写 `Number(...)` + `Number.isInteger`
 * + 正则 + `if (!ok) return reply.code(400)`，同一类校验在十几个文件里各写一遍，
 * 口径还不一致（有的 trim 有的不 trim、有的把 NaN 当 0、有的当 400）。
 * 现在把「形状」交给 schema 声明，把「业务判断」留在 handler 里，两者不混。
 *
 * 只用 zod 做**校验**，不做响应序列化：`serializerCompiler` 不给全局挂，
 * 因为本项目所有响应都是手写对象，挂上全局序列化器对现有路由是纯风险、零收益。
 * 响应 schema 等阶段 4 生成 OpenAPI 时再按需声明。
 *
 * 关于版本：`fastify-type-provider-zod@^6.1` 是当前能配 Fastify 5.2.x 的版本线；
 * v7 会要求 Fastify ≥5.5（决策 A-2' 记录过这个坑），不要随手升级。
 */
import type { FastifyInstance } from 'fastify'
import { validatorCompiler } from 'fastify-type-provider-zod'
import { z } from 'zod'

export { z }
export type { ZodTypeProvider } from 'fastify-type-provider-zod'

/**
 * 挂上 zod 校验器。必须在注册路由**之前**调用。
 *
 * 只影响声明了 `schema` 的路由；没声明的路由行为完全不变（这是渐进迁移的前提：
 * 迁一个路由，其他路由一点不受影响）。
 */
export function registerValidation(app: FastifyInstance): void {
  app.setValidatorCompiler(validatorCompiler)
}

/**
 * 路由 `:id` 参数：正整数。
 *
 * `z.coerce` 是为了兼容 query/params 里的字符串形式（`?id=3` 拿到的是 `"3"`）；
 * 每个约束都写了中文 message，因为它们会原样出现在前端提示里
 * （如「params.id：id 必须是正整数」），默认英文消息没法给用户看。
 */
export const positiveIdParams = z.object({
  id: z.coerce
    .number({ message: 'id 必须是数字' })
    .int('id 必须是整数')
    .positive('id 必须是正整数'),
})

/** 可选的「非负整数」查询/表单项：`undefined` 表示没传，不做默认值填充 */
export const optionalNonNegativeInt = z.coerce
  .number({ message: '必须是非负整数' })
  .int('必须是非负整数')
  .min(0, '必须是非负整数')
