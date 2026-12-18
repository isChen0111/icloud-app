/**
 * 重复项路由（3.5-15）
 *
 *   GET    /api/duplicates              待确认 / 已确认 / 已忽略三段（库卡片入口与弹窗共用）
 *   POST   /api/duplicates/:id          把 :id 标为 `keepId` 的重复项（body: { keepId }）
 *   DELETE /api/duplicates/:id          解除标记（照片墙立刻恢复显示）
 *   POST   /api/duplicates/:id/ignore   判断「不是重复」，以后不再列出
 *   DELETE /api/duplicates/:id/ignore   取消「不是重复」，重新列回待确认
 *
 * 语义边界（与 assets/duplicates.ts 的文件头一致）：
 *   - 只写 `dup_of` 一列，**不删文件**。真正的删除仍走 DELETE /api/assets（那里有
 *     云端三键复核与本机校验），本接口不提供「顺手删掉」的捷径。
 *   - 写操作走作用域默认规则（owner + 必须是挂载库），不额外豁免 ——
 *     「隐藏一条照片」和「删一张照片」同属会改变用户所见的数据操作。
 */
import type { FastifyInstance } from 'fastify'
import type Database from 'better-sqlite3'
import { getDb } from '../db/index.js'
import {
  DuplicateMarkError,
  ignoreDuplicate,
  markDuplicate,
  reviewDuplicatesCached,
  unignoreDuplicate,
  unmarkDuplicate,
} from '../assets/duplicates.js'

function parseId(raw: unknown): number | null {
  const n = Number(raw)
  return Number.isInteger(n) && n > 0 ? n : null
}

function countsOf(review: ReturnType<typeof reviewDuplicatesCached>) {
  return {
    suspectedCount: review.items.length,
    resolvedCount: review.resolved.length,
    ignoredCount: review.ignored.length,
  }
}

/** 三个列表 + 两个计数：弹窗与库卡片入口共用同一份口径（缓存按数据版本/重复标记版本失效） */
function summary(db: Database.Database) {
  const review = reviewDuplicatesCached(db)
  return { ...review, ...countsOf(review) }
}

/** 只要计数：顶栏提示、设置页卡片走轻量接口，不序列化三段完整列表 */
function counts(db: Database.Database) {
  return countsOf(reviewDuplicatesCached(db))
}

export async function registerDuplicateRoutes(app: FastifyInstance): Promise<void> {
  const db = getDb()

  app.get('/api/duplicates', async (_req, reply) => {
    return reply.send(summary(db))
  })

  app.get('/api/duplicates/counts', async (_req, reply) => {
    return reply.send(counts(db))
  })

  app.post('/api/duplicates/:id', async (req, reply) => {
    const id = parseId((req.params as { id: string }).id)
    if (id === null) return reply.code(400).send({ error: 'invalid id' })
    const keepId = parseId((req.body as { keepId?: unknown } | undefined)?.keepId)
    if (keepId === null) return reply.code(400).send({ error: 'keepId 必须是正整数' })

    try {
      markDuplicate(db, id, keepId)
    } catch (err) {
      if (err instanceof DuplicateMarkError) {
        const status = err.code === 'NOT_FOUND' ? 404 : 400
        return reply.code(status).send({ error: err.message, code: err.code })
      }
      throw err
    }

    return reply.send({ ok: true, ...counts(db) })
  })

  app.delete('/api/duplicates/:id', async (req, reply) => {
    const id = parseId((req.params as { id: string }).id)
    if (id === null) return reply.code(400).send({ error: 'invalid id' })

    const changed = unmarkDuplicate(db, id)
    return reply.send({ ok: true, changed, ...counts(db) })
  })

  app.post('/api/duplicates/:id/ignore', async (req, reply) => {
    const id = parseId((req.params as { id: string }).id)
    if (id === null) return reply.code(400).send({ error: 'invalid id' })
    try {
      ignoreDuplicate(db, id)
    } catch (err) {
      if (err instanceof DuplicateMarkError)
        return reply.code(404).send({ error: err.message, code: err.code })
      throw err
    }
    return reply.send({ ok: true, ...counts(db) })
  })

  app.delete('/api/duplicates/:id/ignore', async (req, reply) => {
    const id = parseId((req.params as { id: string }).id)
    if (id === null) return reply.code(400).send({ error: 'invalid id' })
    const changed = unignoreDuplicate(db, id)
    return reply.send({ ok: true, changed, ...counts(db) })
  })
}
