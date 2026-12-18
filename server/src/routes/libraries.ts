/**
 * 照片库路由（多库运行时，2026-12-17 重构）
 *
 * GET   /api/libraries            ：库列表（account 打码，不泄露完整邮箱）
 * POST  /api/libraries {name}     ：新建库（不再有全局激活语义）
 * PATCH /api/libraries/:id/config ：更新单库同步/缓存配置
 * POST  /api/libraries/:id/transfer：转移库归属（仅超管）
 * DELETE /api/libraries/:id       ：删除库（只释放该库自己的运行时资源）
 *
 * 切库已变为纯前端视图切换（浏览器本地状态 + plib_lib cookie 提示），
 * 不再有服务端 PATCH /active / 停 watcher / 清队列 / 全局重扫。
 */
import type { FastifyInstance } from 'fastify'
import { positiveIdParams, z, type ZodTypeProvider } from '../core/validation.js'
import { sendError } from '../core/errors.js'
import { createLogger } from '../core/logger.js'
import {
  listLibraries,
  getLibraryById,
  createLibrary,
  findLibraryByName,
  transferLibraries,
  updateLibraryConfig,
  type LibraryRow,
} from '../db/libraries.js'
import fs from 'node:fs'
import path from 'node:path'
import { countAssets, countAssetsCached, countCacheToken } from '../libraries/counts.js'
import { createLibraryBody, libraryConfigBody } from '../libraries/schemas.js'
import { deleteLibraryFlow } from '../libraries/deleteFlow.js'
import { assertIdle } from '../core/jobs.js'
import { listLibraryIdsOf, listLibrariesOf } from '../db/libraries.js'
import { requireSuper } from '../http/session.js'
import { getUserById } from '../core/registry/users.js'
import { libraryPathsOf, runWithLibrary } from '../core/libraryRuntime.js'

const log = createLogger('libraries')

function toPublic(row: LibraryRow) {
  return {
    id: row.id,
    name: row.name,
    account: row.account,
    authStatus: row.auth_status,
    lastSyncAt: row.last_sync_at,
    createdAt: row.created_at,
    libraryRoot: row.library_root,
    cacheDir: row.cache_dir,
    cookieDir: row.cookie_dir,
    untilFound: row.until_found,
    recentLimit: row.recent_limit,
    detailCacheDays: row.detail_cache_days,
    pauseWatcherDuringTransfer: row.pause_watcher_during_transfer !== 0,
  }
}

/**
 * 库名解析器：按 id 查库名（任务状态里自带的 libraryId 优先）。
 * 不再有「null 表示当前激活库」的回退——多库运行时没有全局激活库。
 */
export type LibraryNameOf = (id: number | null) => string | null

/** 生产环境用的解析器：按 id 查库名 */
export function busyLibraryName(id: number | null): string | null {
  const lib = id != null ? getLibraryById(id) : null
  return lib?.name ?? null
}

// 忙碌守卫（15 个分支的矩阵）已迁到 core/jobs.ts 的 assertIdle()（阶段 3-2）：
// 它和顶栏的 activeJob() 是同一组判定，分成两处写迟早会说岔。

export async function registerLibraryRoutes(app: FastifyInstance): Promise<void> {
  const typed = app.withTypeProvider<ZodTypeProvider>()

  app.get('/api/libraries', async (request, reply) => {
    const user = request.currentUser
    if (!user) return sendError(reply, 401, '请先登录', 'UNAUTHENTICATED')

    // 这个接口的语义是「我的照片库」：超管也只看自己的。别人的库在
    // `/api/users/:id/libraries` 的管理视图里，两者不混（管理权 ≠ 浏览权）。
    // 计数 token 必须按库取：零库用户请求本接口时没有请求作用域，不能读当前库状态代理。
    const visible = new Set(listLibraryIdsOf(user.id))
    return {
      libraries: listLibraries()
        .filter((l) => visible.has(l.id))
        .map((l) => {
          const pub = toPublic(l)
          const dbPath = path.join(l.cache_dir, 'library.db')
          const token = countCacheToken(l.id, dbPath)
          return {
            ...pub,
            ...countAssetsCached(dbPath, token),
            cookieDir: pub.cookieDir,
            ownedByMe: true,
          }
        }),
    }
  })

  typed.post('/api/libraries', { schema: { body: createLibraryBody } }, async (request, reply) => {
    const name = request.body.name ?? ''
    // 库名「每用户唯一」，重名判断收窄到本用户名下
    const ownerUserId = request.currentUser?.id
    if (!ownerUserId) return sendError(reply, 401, '请先登录', 'UNAUTHENTICATED')
    const existing = findLibraryByName(name, ownerUserId)
    if (existing) return sendError(reply, 409, '库名已存在', 'LIB_NAME_TAKEN')

    const lib = createLibrary(name, ownerUserId)
    // 新库不激活、不切上下文：等前端选择打开它时，首次 owner 请求会触发懒初始化
    return reply.code(201).send({
      ok: true,
      library: toPublic(getLibraryById(lib.id)!),
      note: '已创建，可在照片库管理中选择打开',
    })
  })

  /**
   * 更新单库同步参数：untilFound（增量：连续 N 个已存在则停，默认 20）
   *                       recentLimit（下载限量，0=全量不限，默认 0）
   * 环境变量 ICLOUDPD_RECENT 已废弃并移除（config.ts 不再读取），下载限量按库在此配置。
   */
  typed.patch(
    '/api/libraries/:id/config',
    { schema: { params: positiveIdParams, body: libraryConfigBody } },
    async (request, reply) => {
      const { id } = request.params
      const target = getLibraryById(id)
      if (!target) return reply.code(404).send({ error: '库不存在' })
      const body = request.body
      updateLibraryConfig(id, {
        untilFound: body.untilFound,
        recentLimit: body.recentLimit,
        detailCacheDays: body.detailCacheDays,
        pauseWatcherDuringTransfer: body.pauseWatcherDuringTransfer,
      })
      const updated = getLibraryById(id)!
      return reply.send({
        ok: true,
        config: {
          untilFound: updated.until_found,
          recentLimit: updated.recent_limit,
          detailCacheDays: updated.detail_cache_days,
          pauseWatcherDuringTransfer: updated.pause_watcher_during_transfer !== 0,
        },
      })
    },
  )

  /**
   * 转移库归属（S6，二期第一项）
   *
   * 为什么需要它：一期的跨账号搬库只有一条路——**删账号时「一键把库转给我」**。
   * 那条路能完成搬库，代价是账号必须消失。而真实需求常常只是「这个库从这个账号
   * 挪到那个账号」，比如家人先用自己的账号建了库、后来想把库归到主账号下。
   *
   * 与「删库」的区别（文案与后端都必须说清）：这里**不删任何东西**——
   * 照片、缩略图缓存、`library.db`、iCloud 登录状态都留在原地，只改
   * `libraries.owner_user_id` 一个字段。磁盘上一个字节都不移动。
   *
   * 四条约束：
   *   ① 仅超管。这是「把数据交给谁」的决定，普通用户不该能把库甩给别人；
   *   ② 目标账号必须存在（否则 404，别写出一个指向空气的归属）；
   *   ③ 已经归目标所有 → 409：静默成功会让前端以为「转过去了」而实际什么也没变；
   *   ④ **目标库有任务在跑时拒绝（`LIBRARY_BUSY`）**：扫描/导入/同步/对齐/迁移进行中
   *      变更归属会让任务状态的归属与访问权限出现窗口，直接 409 并提示等待或取消。
   *      （多库运行时没有全局激活库/挂载点，不再有「激活库不许转」的限制。）
   *
   * 同名校验：目标名下有同名库时拒绝（`LIBRARY_NAME_TAKEN`）。库名是同一个人名下的
   * 唯一标签，两份同名库会让之后的删库、对齐、切换全部说不清在说哪一个。
   */
  typed.post(
    '/api/libraries/:id/transfer',
    {
      schema: { params: positiveIdParams, body: z.object({ toUserId: z.coerce.number().int().positive() }) },
    },
    async (request, reply) => {
      const guard = requireSuper(request, '转移照片库')
      if (guard.error) return sendError(reply, guard.error.status, guard.error.message, guard.error.code)

      const lib = getLibraryById(request.params.id)
      if (!lib) return sendError(reply, 404, '库不存在', 'LIBRARY_NOT_FOUND')

      const target = getUserById(request.body.toUserId)
      if (!target) return sendError(reply, 404, '目标账号不存在', 'USER_NOT_FOUND')

      if (lib.owner_user_id === target.id) {
        return sendError(
          reply,
          409,
          `「${lib.name}」已经在「${target.username}」名下，不需要转移`,
          'ALREADY_OWNER',
        )
      }
      // 转移归属不移动任何磁盘文件；但若该库有任务正在执行/扫描，先拒绝避免归属变更期间写错状态
      const busy = runWithLibrary(libraryPathsOf(lib), () =>
        assertIdle('transfer', { nameOf: busyLibraryName }),
      )
      if (busy) return sendError(reply, 409, busy, 'LIBRARY_BUSY')

      const taken = listLibrariesOf(target.id).map((l) => l.name)
      if (taken.includes(lib.name)) {
        return sendError(
          reply,
          409,
          `「${target.username}」名下已经有一个叫「${lib.name}」的照片库。请先给其中一个改名，再转移。`,
          'LIBRARY_NAME_TAKEN',
        )
      }

      transferLibraries([lib.id], target.id)
      log.info(`[libraries] 转移库归属：${lib.name}（id=${lib.id}）→ ${target.username}（id=${target.id}）`)
      return reply.send({
        library: {
          id: lib.id,
          name: lib.name,
          owner: { id: target.id, username: target.username, nickname: target.nickname },
        },
      })
    },
  )

  /**
   * 删除照片库（仅本地：注册 + 缓存；勾选时连同本地照片副本一起删）
   *
   * 删除范围说明（安全边界，用户确认弹窗同文案）：
   *   - 永远删除：meta.db 库注册 + server/cache/lib<id>（缩略图/library.db/stats/cookies 会话）
   *   - 可选删除（removePhotos=true）：PhotoLib/lib<id> 整棵照片根；云端原片不动
   *   - 绝不调用 icloudpd 删除类命令
   *
   * **来源分红线（S4，2026-12-14）**：这个库里的照片分两类，删掉的后果完全不同——
   *   - `source = 'icloud'`：从 iCloud 同步下来的副本，云端有原件，删了可以再同步回来
   *   - `source = 'import'`：用户上传或本机迁移进来的，**云端没有原件**，删了就是永久丢失
   * 所以当 `removePhotos=true` 且库里存在导入来源的资产时，必须再要一个显式确认位
   * `confirmImportLoss`。这是后端**强制**的，不是靠前端文案自觉：前端哪天把提示改成
   * 统一的一句「云端原片不受影响」，这条校验仍然会把它拦下来。
   *
   * 校验位置必须在 `deleteLibraryFlow` **之前**——那个函数一进去就开始 rm 目录，
   * 等它跑完再返回 409 已经没有照片可救了。
   *
   * 约束：
   *   - 该库有任务/扫描在途 → 409（deleteFlow 内也会再校验一次）
   *   - 删除最后一个库 → 正常删掉，无全局激活切换动作
   */
  typed.delete('/api/libraries/:id', { schema: { params: positiveIdParams } }, async (request, reply) => {
    const { id } = request.params
    const lib = getLibraryById(id)
    if (!lib) return reply.code(404).send({ error: '库不存在' })

    // 请求作用域已绑定到目标库（路径 :id 优先），assertIdle 看到的是该库自己的任务状态
    const busy = assertIdle('delete', { nameOf: busyLibraryName })
    if (busy) return reply.code(409).send({ error: busy })

    const body = request.body as { removePhotos?: boolean; confirmImportLoss?: boolean } | null
    const removePhotos = body?.removePhotos === true

    if (removePhotos) {
      // 实时数，不走缓存（理由见 countAssets 的注释）
      const counts = countAssets(path.join(lib.cache_dir, 'library.db'))
      const importTotal = counts.imported.photos + counts.imported.videos
      if (importTotal > 0 && body?.confirmImportLoss !== true) {
        return reply.code(409).send({
          error:
            `这个库里还有 ${importTotal} 个本地导入的照片/视频，云端没有原件，删除后无法恢复。` +
            `请确认后再删。`,
          code: 'IMPORT_ASSETS_WILL_BE_LOST',
          // 明细给前端展示用：让文案能写出具体数字，而不是笼统的「有些照片」
          details: {
            imported: counts.imported,
            icloud: counts.icloud,
            libraryRoot: lib.library_root,
          },
        })
      }
    }

    const result = await deleteLibraryFlow(lib, removePhotos)
    return reply.code(result.status).send(result.body)
  })
}
