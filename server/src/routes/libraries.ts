/**
 * 照片库路由（P0 单活跃库模型）
 *
 * GET   /api/libraries            ：库列表（account 打码，不泄露完整邮箱）
 * POST  /api/libraries {name}     ：新建库并激活（首次引导「设置库名」步骤）
 * PATCH /api/libraries/:id/active ：切换激活库（热切换：停 watcher → 清队列 → 关 DB
 *                                   → 覆写 config → 重开 DB → 重扫 → 启 watcher）
 *
 * 热切换保证（对应架构文档 §3.2.2）：
 *   1. 同步任务在跑/在等重试时拒绝切换（409），避免 icloudpd 进程写错库目录；
 *   2. 缩略图队列清空 + 进度复位，旧库任务不会串到新库；
 *   3. 现有路由持有 getDb() 代理，切库后自动指向新库连接，零改动。
 */
import type { FastifyInstance } from 'fastify'
import { positiveIdParams, z, type ZodTypeProvider } from '../core/validation.js'
import { sendError } from '../core/errors.js'
import { createLogger } from '../core/logger.js'
import {
  listLibraries,
  getLibraryById,
  getActiveLibrary,
  createLibrary,
  findLibraryByName,
  setActiveLibrary,
  transferLibraries,
  updateLibraryConfig,
  type LibraryRow,
} from '../db/libraries.js'
import { getCurrentLibrary } from '../context.js'
import fs from 'node:fs'
import path from 'node:path'
import { countAssets, countAssetsCached, countCacheToken } from '../libraries/counts.js'
import { createLibraryBody, libraryConfigBody } from '../libraries/schemas.js'
import { switchToLibrary } from '../libraries/switchFlow.js'
import { deleteLibraryFlow } from '../libraries/deleteFlow.js'
import { assertIdle } from '../core/jobs.js'
import { listLibraryIdsOf, listLibrariesOf } from '../db/libraries.js'
import { requireSuper } from '../http/session.js'
import { setLibraryCookie } from '../http/library-scope.js'
import { getUserById } from '../core/registry/users.js'

const log = createLogger('libraries')

function toPublic(row: LibraryRow) {
  return {
    id: row.id,
    name: row.name,
    account: row.account,
    authStatus: row.auth_status,
    lastSyncAt: row.last_sync_at,
    createdAt: row.created_at,
    active: row.active === 1,
    libraryRoot: row.library_root,
    cacheDir: row.cache_dir,
    cookieDir: row.cookie_dir,
    untilFound: row.until_found,
    recentLimit: row.recent_limit,
    detailCacheDays: row.detail_cache_days,
  }
}

/**
 * 库名解析器：`null` 表示「当前激活库」。
 *
 * 让路由注入而不是守卫自己查库：守卫要能纯函数单测（不碰 DB、不依赖真实 cache），
 * 一旦它自己去读 meta.db，测试就会读到你本机的库名，文案断言立刻碎掉。
 */
export type LibraryNameOf = (id: number | null) => string | null

/** 生产环境用的解析器：按 id 查库名，id 为 null 取当前激活库 */
export function busyLibraryName(id: number | null): string | null {
  // 不要用 getCurrentLibrary()：它会读请求作用域，而 PATCH /api/libraries/:id/active
  // 的作用域正是「要切过去的目标库」。守卫报错时任务其实跑在激活库上，用作用域会把
  // 目标库名字安到正在执行的任务头上（实际是 A 在扫描，却提示 B 正在扫描）。
  const lib = id != null ? getLibraryById(id) : getActiveLibrary()
  return lib?.name ?? null
}

// 忙碌守卫（15 个分支的矩阵）已迁到 core/jobs.ts 的 assertIdle()（阶段 3-2）：
// 它和顶栏的 activeJob() 是同一组判定，分成两处写迟早会说岔。

export async function registerLibraryRoutes(app: FastifyInstance): Promise<void> {
  const typed = app.withTypeProvider<ZodTypeProvider>()

  app.get('/api/libraries', async (request, reply) => {
    const user = request.currentUser
    // 阶段 4-C：库列表按「谁看得见」过滤。
    //
    // 改造前这里直接 `listLibraries()`，任何人都拿到全部库（含 libraryRoot / cacheDir /
    // cookieDir 三个本地路径）。单用户时无所谓，加了账号体系后这就是一个口子：
    // 局域网里一台未登录的设备，`curl /api/libraries` 就能得到所有库名与目录。
    // 作用域钩子（http/library-scope.ts）只管「单个库的读与写」，列表接口不在它覆盖范围内——
    // 这类「聚合了多个库」的接口必须自己过滤。
    if (!user) return sendError(reply, 401, '请先登录', 'UNAUTHENTICATED')

    const current = getCurrentLibrary()
    // token 在循环外算一次：同一次响应里所有库共享同一份状态快照，口径一致
    const token = countCacheToken()
    // 这个接口的语义是「我的照片库」：超管也只看自己的。别人的库在
    // `/api/users/:id/libraries` 的管理视图里，两者不混（管理权 ≠ 浏览权）。
    const visible = new Set(listLibraryIdsOf(user.id))
    // 自愈：旧版失败切库可能把 plib_lib 写成了非激活库；列表是前端刷新库状态的
    // 权威入口，若真正的激活库属于本人，就顺手把 cookie 钉回去，避免 /api/stats
    // 继续按脏 cookie 读另一个库。
    const active = getActiveLibrary()
    if (active && visible.has(active.id)) setLibraryCookie(reply, active.id)
    return {
      libraries: listLibraries()
        .filter((l) => visible.has(l.id))
        .map((l) => {
          const pub = toPublic(l)
          return {
            ...pub,
            ...countAssetsCached(path.join(l.cache_dir, 'library.db'), token),
            // 列表里只剩自己的库，cookie_dir 一律给。别人的库根本不会出现在这里，
            // 超管要看也只能看到聚合数（见 /api/users/:id/libraries）。
            cookieDir: pub.cookieDir,
            ownedByMe: true,
          }
        }),
      /**
       * 激活库 id（S3 收窄）。
       *
       * `getCurrentLibrary()` 在 managed 场景下会返回**别人的**那一行（作用域登记了库行、
       * 上下文没切）。若照旧回它的 id，超管打开自己的界面会看到一个不在自己列表里的
       * `activeId`，前端顶栏与缩略图 URL 都会跟着串到别人的库上。
       * 列表里没有它，就不该报它——回 null 让前端按「无可激活库」处理。
       */
      activeId: current && visible.has(current.id) ? current.id : null,
    }
  })

  typed.post('/api/libraries', { schema: { body: createLibraryBody } }, async (request, reply) => {
    const name = request.body.name ?? ''
    // 库名「每用户唯一」，重名判断收窄到本用户名下。
    //
    // 归属必须是确定的人：`owner_user_id` 现在是 NOT NULL，已经没有
    // 「先建个无主库、下次启动再认领」那条路了，所以身份缺失直接拒。
    const ownerUserId = request.currentUser?.id
    if (!ownerUserId) return sendError(reply, 401, '请先登录', 'UNAUTHENTICATED')
    const existing = findLibraryByName(name, ownerUserId)
    if (existing) return sendError(reply, 409, '库名已存在', 'LIB_NAME_TAKEN')

    // P2-7：首次建库（当前无库）会触发激活切换（停 watcher/清队列/关 DB），
    // 与切库/删库同等需要过守卫，保持「写操作都过 guard」的一致契约。
    const willActivate = listLibraries().length === 0
    if (willActivate) {
      const busy = assertIdle('switch', { nameOf: busyLibraryName })
      if (busy) return reply.code(409).send({ error: busy })
    }

    const lib = createLibrary(name, ownerUserId)
    // 仅首次建库（无任何库、createLibrary 内部会激活）需要切换上下文启动扫描；
    // 已有激活库时新建库不激活、不切换——主页面/下拉/设置中心的当前库保持不变
    if (lib.active === 1) {
      switchToLibrary(lib.id)
    }
    return reply.code(201).send({
      ok: true,
      library: toPublic(getLibraryById(lib.id)!),
      note: lib.active === 1 ? '已创建并激活；照片墙已切换，浏览器将刷新' : '已创建；当前照片库保持不变',
    })
  })

  typed.patch(
    '/api/libraries/:id/active',
    { schema: { params: positiveIdParams } },
    async (request, reply) => {
      const { id } = request.params
      const target = getLibraryById(id)
      if (!target) return reply.code(404).send({ error: '库不存在' })
      if (target.active === 1) {
        setLibraryCookie(reply, id)
        return reply.send({ ok: true, activeId: id, unchanged: true })
      }

      const busy = assertIdle('switch', { nameOf: busyLibraryName })
      if (busy) {
        // 切库被守卫拒绝时一定要把「上次看的库」钉回真正激活的库：否则浏览器里
        // 残留的旧 cookie（或之前失败切库写进去的目标库）会让 /api/stats 继续读目标库，
        // 界面出现「顶栏 A、统计 B、照片墙 B」的混合状态。
        const active = getActiveLibrary()
        if (active) setLibraryCookie(reply, active.id)
        return reply.code(409).send({ error: busy })
      }
      switchToLibrary(id)
      setLibraryCookie(reply, id)
      return reply.send({ ok: true, activeId: id })
    },
  )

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
      })
      const updated = getLibraryById(id)!
      return reply.send({
        ok: true,
        config: {
          untilFound: updated.until_found,
          recentLimit: updated.recent_limit,
          detailCacheDays: updated.detail_cache_days,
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
   *   ④ **当前激活库不许转**：挂载点（watcher、缩略图队列、各任务单例）还指着它，
   *      转走之后超管自己的写操作会全部撞上 `LIBRARY_NOT_MOUNTED`，
   *      而挂载点却挂在别人的库上——这类「半切换」只能靠切库恢复，不如直接拒绝并指路。
   *      删库时能自动切走是因为那个库马上就不存在了；这里库还活着，没有「必须切」的理由。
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
      if (lib.active === 1) {
        return sendError(
          reply,
          409,
          `「${lib.name}」是当前激活库，请先在「照片库管理」里切换到其他库，再转移它。`,
          'LIBRARY_IS_MOUNTED',
        )
      }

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
   *   - 同步任务执行中 → 409（防止删到正在写入的目录）
   *   - 删除当前激活库 → 自动切到剩余库（id 最小）；删最后一个 → 回到无库状态
   */
  typed.delete('/api/libraries/:id', { schema: { params: positiveIdParams } }, async (request, reply) => {
    const { id } = request.params
    const lib = getLibraryById(id)
    if (!lib) return reply.code(404).send({ error: '库不存在' })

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
