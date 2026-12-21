/**
 * 服务入口
 *
 * 启动流程：
 *   ① 初始化数据库（建表）
 *   ② 注册全部 API 路由
 *   ③ 每次启动都触发后台全量增量同步（缩略图懒生成，不阻塞启动）
 *   ④ 打印访问地址
 *
 * 学习提示：Fastify 5 的插件式组织 —— 每个路由文件是一个 register 函数，
 * 在这里统一挂载，互不依赖。
 */
import Fastify, { type FastifyInstance } from 'fastify'
import fastifyStatic from '@fastify/static'
import fastifyMultipart from '@fastify/multipart'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { config } from './config.js'
import { dataRoot, detectLegacyDefaultData } from './core/dataRoot.js'
import { backupMetaDbOncePerDay } from './db/metaBackup.js'
import { bootstrapSuper } from './core/registry/bootstrap.js'
import { purgeExpiredSessions } from './core/registry/sessions.js'
import { registerSession } from './http/session.js'
import { registerLibraryScope } from './http/library-scope.js'
import { registerAuditLog } from './http/audit.js'
import { purgeOldAudit } from './core/audit.js'
import { registerErrorHandler } from './core/errors.js'
import { registerValidation } from './core/validation.js'
import { createLogger } from './core/logger.js'

const log = createLogger('app')
import { registerLibraryLifecycle } from './core/libraryLifecycle.js'
import { resourceProfile, describeResourceProfile } from './core/resources.js'
import { getMetaDb } from './db/libraries.js'
import { registerAssetRoutes } from './routes/assets.js'
import { registerThumbRoutes } from './routes/thumb.js'
import { registerVideoRoutes } from './routes/video.js'
import { registerStatsRoutes } from './routes/stats.js'
import { registerSearchRoutes } from './routes/search.js'
import { registerInfoRoutes } from './routes/info.js'
import { registerThumbnailErrorRoutes } from './routes/thumbnail-errors.js'
import { registerDuplicateRoutes } from './routes/duplicates.js'
import { registerLibraryRoutes } from './routes/libraries.js'
import { registerAuthRoutes } from './routes/auth.js'
import { registerSyncRoutes } from './routes/sync.js'
import { registerImportRoutes } from './routes/import.js'
import { registerCloudDiffRoutes } from './routes/clouddiff.js'
import { registerMigrateRoutes } from './routes/migrate.js'
import { registerEnvRoutes } from './routes/env.js'
import { registerThumbCacheRoutes } from './routes/thumbCache.js'
import { registerTaskRoutes } from './routes/tasks.js'
import { registerSessionRoutes } from './routes/session.js'
import { registerUserRoutes } from './routes/users.js'
import { registerPerformanceRoutes } from './routes/performance.js'
import { initializePerformancePreset } from './core/performancePreset.js'
import { startDetailCacheScheduler } from './pipeline/detailCache.js'
import { resolveMultipartOptions } from './import/upload.js'
import { probeFfmpeg } from './ffmpeg.js'
import { shutdown } from './shutdown.js'

/** 项目根目录（server/src/../..） */
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

/**
 * 旧版默认布局保护：代码升级后若还没迁移数据，不能在空的 data/ 里新建注册表、
 * 让用户误以为所有照片库都丢了。检测到旧目录且新 meta.db 不存在时直接中止并提示迁移命令。
 */
function assertDefaultDataRootReady(): void {
  if (dataRoot.configured) return
  if (fs.existsSync(path.join(dataRoot.cacheDir, 'meta.db'))) return
  const legacy = detectLegacyDefaultData()
  if (!legacy) return
  throw new Error(
    [
      '检测到旧版默认数据目录，但新数据根 data/ 下还没有 meta.db：',
      `  旧照片库：${legacy.photoLibDir}`,
      `  旧缓存：  ${legacy.cacheDir}`,
      '请先停止服务，在 server 目录执行 npm run build，然后：',
      '  npm run migrate:data-root -- --dry-run   # 预览迁移计划',
      '  npm run migrate:data-root -- --yes       # 确认后执行迁移',
      '或在项目根创建 data-dir.txt 指向已有数据目录。',
    ].join('\n'),
  )
}

async function main(): Promise<void> {
  assertDefaultDataRootReady()
  // ① 库注册表初始化（meta.db）；有激活库则覆写全局 config 为该库路径
  //    （现有模块零改动复用）；无库 → 前端进入首次引导，不隐式建库。
  //
  // 阶段 3.5-A：备份必须排在 getMetaDb() **之前** —— 迁移是唯一会改 meta.db 结构的动作，
  // 出事之后再备份等于备份了一份坏的。每天只备一份，已备过就跳过。
  backupMetaDbOncePerDay()
  getMetaDb()
  // 读取 meta.db 中保存的性能安全预设并应用到运行中的预算/调度器（缺省 auto）
  initializePerformancePreset()
  // 修复无超管的存量状态；全新安装保留空用户表，由首次设置页创建管理员
  const bootstrap = bootstrapSuper()
  if (bootstrap.superUser) {
    log.info(`[users] 当前超管：${bootstrap.superUser.username}`)
  } else {
    log.info('[users] 首次设置待完成：请在浏览器中创建管理员账号并设置密码')
  }

  const app = Fastify({ logger: true })

  // ①.5 统一错误契约（阶段 2-2）：失败响应一律 `{ error: 人话, code: 机器码 }`。
  //     必须排在所有路由注册之前——hook/handler 只作用于注册之后的路由。
  registerErrorHandler(app)
  // ①.6 输入校验（阶段 2-3）：声明了 schema 的路由由 zod 在 handler 之前拦。
  //     没声明 schema 的路由行为不变，逐路由迁移。
  registerValidation(app)
  // ①.7 请求身份（阶段 3.5-A）：cookie → 会话 → 用户；本机回环自动签发 owner 会话。
  //     必须在所有业务路由之前注册，onRequest 钩子才会作用到它们。
  await registerSession(app)
  purgeExpiredSessions()
  // ①.8 库作用域与权限（阶段 3.5-B）：解析「这次请求看哪个库 + 能不能写」。
  //     必须在 registerSession 之后（要用 currentUser）、所有业务路由之前（钩子只作用于其后注册的路由）。
  //     解析通过后 enterLibraryScope()，之后 handler 里的 libraryPaths() / getDb() 都指向该库。
  await registerLibraryScope(app)
  // 多库运行时（2026-12-17）：没有全局激活库，启动时也不打开任何 library.db；
  // 具体库的目录检查、旧临时文件清理、watcher、首次增量扫描都在该库的第一个 owner 请求时懒初始化
  // （见 core/libraryLifecycle.ts）。
  await registerLibraryLifecycle(app)
  // ①.9 审计（阶段 3.5-B）：写操作落 meta.db 的 audit_log。
  //     必须也在路由之前注册（钩子只对其后注册的路由生效）；与写权限拦截共用同一张规则表，
  //     所以「被 403 拦下的越权尝试」同样会留下记录。
  await registerAuditLog(app)
  purgeOldAudit()

  // 上传（导入本地目录的远程上传）：@fastify/multipart 流式写盘，避免大文件整块进内存。
  // limits.fileSize 用 config.maxUploadBytes（0 = 不设上限）。⚠️ 不能传 undefined：@fastify/multipart
  // 内部对 undefined 会 `?? fastify.initialConfig.bodyLimit` 回落到 Fastify 默认 1 MiB，
  // 导致正常照片/视频也报「request file too large」。因此「不限」必须显式传 Infinity（见 resolveMultipartFileSize）。
  // ⚠️ preservePath 必须开（见 resolveMultipartOptions）：否则 filename 被剥成裸文件名，
  // 上传链路的 mtimes 按相对路径匹配不上，无 EXIF 文件日期会错到「上传当天」。
  await app.register(fastifyMultipart, resolveMultipartOptions(config.maxUploadBytes))

  // 仅允许本机 Vite 开发服务器跨源访问（dev 模式经 Vite 代理转发：浏览器 Origin 是 5173，
  // 而 changeOrigin 已把 Host 改写为后端 8899，两者不同源，必须靠白名单）。
  // 生产模式（后端静态托管）走同源判定：Origin 的 host 与请求 Host 一致即放行
  // （127.0.0.1 / localhost / 局域网 IP / 域名均可，无需维护白名单）。
  const devOrigins = new Set(['http://localhost:5173', 'http://127.0.0.1:5173', 'http://[::1]:5173'])
  /** 同源判定：Origin 与请求 Host 的 hostname + 端口一致（经 URL 规范化，默认端口 80/443 自动等价） */
  function isSameOrigin(origin: string | undefined, host: string | undefined): boolean {
    if (!origin || !host) return false
    try {
      const o = new URL(origin)
      const h = new URL(`http://${host}`)
      return o.hostname.toLowerCase() === h.hostname.toLowerCase() && o.port === h.port
    } catch {
      return false
    }
  }
  app.addHook('onRequest', async (request, reply) => {
    const origin = request.headers.origin
    const allowed =
      origin !== undefined && (devOrigins.has(origin) || isSameOrigin(origin, request.headers.host))
    if (allowed) {
      reply.header('Access-Control-Allow-Origin', origin)
      reply.header('Vary', 'Origin')
      reply.header('Access-Control-Allow-Headers', 'Content-Type, Range')
      reply.header('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS')
    }
    if (request.method === 'OPTIONS') {
      return reply.code(allowed ? 204 : 403).send()
    }
    // 副作用请求（非 GET/HEAD）带非允许 Origin → 403。
    // 威胁模型 = 恶意网页跨站调用本机 API（删照片/触发扫描/操作失败项）；
    // 跨站必有 Origin，且其 host 与本机 Host 不一致 → 拒绝。
    // curl / 本地脚本 / 无 Origin 的直连 → 放行（浏览器外无跨站 Origin 语义）。
    if (origin !== undefined && !allowed && !['GET', 'HEAD'].includes(request.method)) {
      return reply.code(403).send({ error: 'forbidden origin' })
    }
  })

  // ② 路由
  await registerAssetRoutes(app)
  await registerThumbRoutes(app)
  await registerVideoRoutes(app)
  await registerStatsRoutes(app)
  await registerSearchRoutes(app)
  await registerInfoRoutes(app)
  await registerThumbnailErrorRoutes(app)
  await registerDuplicateRoutes(app)
  await registerLibraryRoutes(app)
  await registerAuthRoutes(app)
  await registerSyncRoutes(app)
  await registerImportRoutes(app)
  await registerCloudDiffRoutes(app)
  await registerMigrateRoutes(app)
  await registerEnvRoutes(app)
  await registerThumbCacheRoutes(app)
  await registerTaskRoutes(app)
  await registerSessionRoutes(app)
  await registerUserRoutes(app)
  await registerPerformanceRoutes(app)

  // ②.5 生产模式静态托管：若 web/dist 存在（已 build），把前端挂到根路径。
  //     开发模式下没有 dist，走 Vite 5173 + proxy，不影响。
  const distDir = path.join(projectRoot, 'web', 'dist')
  if (fs.existsSync(distDir)) {
    await app.register(fastifyStatic, {
      root: distDir,
      prefix: '/',
    })
    log.info(`   前端:    http://127.0.0.1:${config.port}/`)
  }

  // ③ 启动监听（R-19：必须排在启动扫描之前）。
  //    runScan 的首段是全同步遍历（readdirSync + 每文件 statSync），
  //    放在 listen 之前会把「端口打开」一起拖住几秒，前端表现为「后端没起来」。
  //    监听地址可配置：默认 0.0.0.0 局域网可访问；设 HOST=127.0.0.1 仅本机。
  await app.listen({ port: config.port, host: config.host })
  // 启动横幅：打印资源画像与槽位（多库运行时不再有「当前激活库」）
  log.info(`📸 本地 iCloud 照片浏览器后端已启动`)
  log.info(`   ${describeResourceProfile(resourceProfile)}`)
  log.info(`   API:    http://127.0.0.1:${config.port}/api/stats`)
  log.info('   照片库: 按请求显式库上下文加载（首次 owner 请求时懒初始化 watcher 与增量扫描）')

  // ③.2 二进制自检（不阻塞）：跑一次 `ffmpeg -version`，把版本写进日志。
  //     shared 构建只拷了 exe、漏了同目录 DLL 时，进程会在启动瞬间退出且 stderr 为空，
  //     等到第一次抽帧才报错的话，根因藏在「缩略图生成失败」里看不出来。
  void probeFfmpeg()

  // ③.5 进程收尾（审查 C-16）：Ctrl+C / kill / tsx watch 重启都会走到这些信号。
  //    没有它，每次重启都留孤儿 icloudpd 与 exiftool，WAL 也不 checkpoint。
  //
  // ⚠️ 平台限制（别指望它解决所有场景）：
  //    - Windows 上 Node 只支持 SIGINT（Ctrl+C）与 SIGBREAK，SIGTERM 注册了也永远不会触发
  //    - `tsx watch` 重启子进程在 Windows 走 TerminateProcess，不会触发任何 handler
  //    所以真正兜住「重启残留」的是两处：这里（用户主动 Ctrl+C）与
  //    auth.ts 的 killResidualIcloudpd()（下次认证前清掉占着 8080 的旧 icloudpd）。
  for (const sig of ['SIGINT', 'SIGBREAK', 'SIGTERM'] as const) {
    process.on(sig, () => {
      void shutdown(app, sig).then(() => process.exit(0))
    })
  }
  // 兜底：未捕获异常 / 未处理的拒绝。Node 默认会直接退出，这里先收尾再退，
  // 至少不把子进程变成孤儿。Fastify 会自己捕获 handler 异常，不会流到这里。
  process.on('uncaughtException', (err) => {
    log.error('[fatal] 未捕获异常:', err)
    void shutdown(app, 'uncaughtException').then(() => process.exit(1))
  })
  process.on('unhandledRejection', (reason) => {
    log.error('[fatal] 未处理的 Promise 拒绝:', reason)
    void shutdown(app, 'unhandledRejection').then(() => process.exit(1))
  })

  // ⑤ 详情大图缓存治理：启动 30 秒后遍历全部库各自清理一次，之后每 24 小时一次。
  startDetailCacheScheduler()
}

main().catch((err) => {
  log.error('启动失败:', err)
  process.exit(1)
})
