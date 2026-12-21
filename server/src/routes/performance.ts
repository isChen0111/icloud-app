/**
 * 性能预设接口（机器级全局设置）。
 *
 *   GET   /api/performance  ：读取当前预设与资源画像快照（所有登录用户可读，设置页展示用）
 *   PATCH /api/performance  ：切换预设（仅超管；写入 meta.db 的 app_settings 并立即生效）
 *
 * 预设作用于「后续派发」的任务；已在运行的任务不中断、不抢占，缩容时自然消化。
 */
import type { FastifyInstance } from 'fastify'
import { z, type ZodTypeProvider } from '../core/validation.js'
import { sendError } from '../core/errors.js'
import { requireSuper } from '../http/session.js'
import { performancePresetSummaries, publicResourceSnapshot } from '../core/resources.js'
import { getPerformancePreset, setPerformancePreset } from '../core/performancePreset.js'

const patchBody = z.object({
  preset: z.enum(['auto', 'conservative', 'performance'] as const, {
    message: '性能模式只能是 auto / conservative / performance',
  }),
})

export async function registerPerformanceRoutes(app: FastifyInstance): Promise<void> {
  const typed = app.withTypeProvider<ZodTypeProvider>()

  typed.get('/api/performance', async (_request, reply) => {
    reply.header('Cache-Control', 'no-store')
    return {
      preset: getPerformancePreset(),
      resources: publicResourceSnapshot(),
      presets: performancePresetSummaries(),
    }
  })

  typed.patch('/api/performance', { schema: { body: patchBody } }, async (request, reply) => {
    const guard = requireSuper(request, '切换性能模式')
    if (guard.error) return sendError(reply, guard.error.status, guard.error.message, guard.error.code)
    const preset = setPerformancePreset(request.body.preset)
    reply.header('Cache-Control', 'no-store')
    return {
      preset,
      resources: publicResourceSnapshot(),
      presets: performancePresetSummaries(),
    }
  })
}
