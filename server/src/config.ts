/**
 * 全局配置
 *
 * 所有可调参数集中在这里，方便学习与调试。
 * 默认值按本项目约定自动推导：server 目录的上一级是项目根。
 *
 * ⚠️ 照片库 / 缓存 / 数据库三类路径**不支持环境变量覆盖**（2026-11-01 移除 PHOTO_LIBRARY /
 * CACHE_DIR / DB_PATH / META_DB_PATH）：
 * - 多照片库后，每库的照片目录、cache、cookie、library.db、注册表 meta.db 通过绝对路径紧密绑定；
 * - 单独用 env 把其中一项指到别处，会造成「注册表在一处、库文件在另一处」的半迁移状态，
 *   建库时也无法可靠派生新库路径（激活库路径由 core/libraryRuntime.ts 统一持有）；
 * - 库路径统一由建库时按项目根派生并写入 meta.db，运行期再读回来（context.applyLibraryPaths）。
 * 端口、vendor 二进制、调试开关等与库无关的参数仍支持环境变量覆盖。
 */
import os from 'node:os'
import path from 'node:path'
import { projectRoot } from './core/projectRoot.js'
import { libraryPaths } from './core/libraryRuntime.js'

/** 导出项目根（建库/路径派生等场景直接引用，避免按 metaDb 层级推导出错） */
export { projectRoot }

/**
 * 缩略图并发的默认值：核数的一半，夹在 2~6。
 * 为什么不是「等于核数」：sharp/libvips 内部已经按 CPU 并行，外面再开满核数等于超订，
 * 表现为整机响应变慢而吞吐并不提高。
 */
const defaultThumbConcurrency = Math.min(6, Math.max(2, Math.floor(os.cpus().length / 2)))

/** 允许 THUMB_CONCURRENCY 覆盖；非法值（0 / 负数 / NaN）回落默认，不把队列卡死 */
const thumbConcurrency = (() => {
  const raw = Number(process.env.THUMB_CONCURRENCY ?? '')
  if (!Number.isFinite(raw) || raw < 1) return defaultThumbConcurrency
  return Math.min(16, Math.floor(raw))
})()

export const config = {
  /** 后端监听端口 */
  port: Number(process.env.PORT ?? 8899),

  /**
   * 后端监听地址：默认 0.0.0.0（同一局域网设备可访问，配合同源 Origin 判定）。
   * 仅本机访问可设 127.0.0.1（外部设备连接被拒）。
   */
  host: process.env.HOST ?? '0.0.0.0',

  /**
   * 照片库根目录 —— **投影**，不是配置常量（阶段 3-3）。
   *
   * 这三个字段的真实存储已搬到 `core/libraryRuntime.ts`：项目里唯一的「当前库路径」
   * 就是那一个对象。这里保留 getter/setter，是为了让 3-5 之前的老代码
   * （以及几十处测试里 `config.libraryRoot = tmp` 的写法）继续可用——
   * 赋值改的已经是 runtime，不再是 config 上的一个散落变量。
   *
   * 新代码请直接 `import { libraryPaths } from './core/libraryRuntime.js'`，别再用这里。
   * 尤其**不要**用它派生新库路径：它只代表「此刻激活的那个库」。
   */
  get libraryRoot(): string {
    return libraryPaths().root
  },
  set libraryRoot(value: string) {
    libraryPaths().root = value
  },

  /** 缓存目录（投影，见上） */
  get cacheDir(): string {
    return libraryPaths().cacheDir
  },
  set cacheDir(value: string) {
    libraryPaths().cacheDir = value
  },

  /** 激活库 SQLite 文件（投影，见上） */
  get dbPath(): string {
    return libraryPaths().dbPath
  },
  set dbPath(value: string) {
    libraryPaths().dbPath = value
  },

  /**
   * 库注册表 DB（应用级，多库共享一份；固定放 server/cache 根，不随激活库切换）。
   * 记录每个照片库的 名称/根目录/cache 目录/cookie 目录/账号/同步状态/激活标记。
   * 随 cache 清理重建 = 重新注册库，可接受。
   */
  metaDbPath: path.join(projectRoot, 'server', 'cache', 'meta.db'),

  /**
   * icloudpd 可执行文件（黑盒调用，版本锁定）。
   * 默认取 server/vendor 目录（与 ffmpeg 同放 vendor，统一第三方二进制）。
   * 其他机器可用 ICLOUDPD_EXE 覆盖。
   */
  icloudpdExe: process.env.ICLOUDPD_EXE ?? path.join(projectRoot, 'server', 'vendor', 'icloudpd-1.35.0-windows-amd64.exe'),

  /** BtbN ffmpeg full 解压目录（含 libheif；postinstall 下载）。可用 FFMPEG_DIR 覆盖 */
  ffmpegDir: process.env.FFMPEG_DIR ?? path.join(projectRoot, 'server', 'vendor', 'ffmpeg-full'),

  /**
   * 缩略图尺寸档位（对标 iCloud 的 derivativeMSL 分级思想）
   *
   * 2026-11-05 调整（320→480、1600→2560）：原值在 2560×1440 / 100% 缩放的屏上会被放大显示，
   * 这是「看着糊」的真正主因——同尺寸下把质量从 q82 提到 q98 肉眼反而看不出差别。
   * - grid 480：照片墙默认 8 列的格子约 310px，竖图长边 320 时短边只有 240，被 cover 拉到 310
   *   就是 1.29 倍；480 让短边到 360，留 1.55 倍余量。
   * - detail 2560：等于屏幕物理宽度，横图与全景在详情页 1:1 显示，不再放大。
   */
  thumbSizes: {
    /** 网格缩略图：最长边 480px，覆盖网格全部缩放级别 */
    grid: 480,
    /** 详情大图：最长边 2560px（与 2560 宽屏 1:1） */
    detail: 2560,
  } as const,

  /**
   * 缩略图质量（WebP）
   * 实测（4032×3024 源，PSNR 对无损参考）：480 q90 = 38.9dB、2560 q92 = 43.3dB，
   * 均已进入视觉无损区间；再往上加 q95 体积 +30~45%，PSNR 仅 +1dB，肉眼分辨不出。
   */
  thumbQuality: { grid: 90, detail: 92 } as const,

  /**
   * 后台补图与用户请求共享的预览图最大并发数。
   *
   * 8 是硬编码老值，对家用机偏激进：libvips 自己还有一层多线程，8 个 sharp 任务同时上，
   * 批量补图时风扇明显、界面发涩。改成「核数的一半」并夹在 2~6：
   * 老笔记本（4 核→2）与台式机（16 核→6）差一个档次，这个值必须能调，
   * 所以留 `THUMB_CONCURRENCY` 覆盖（改了要重启，调度器在模块加载时定型）。
   *
   * 注意这个预算是**全局**的，不按库分：单机应用的瓶颈是这台电脑，不是哪个库。
   */
  thumbConcurrency,

  /** 视频封面抽取时间点（秒） */
  videoPosterSeek: 1,

  /**
   * FFmpeg 子进程超时（毫秒，修复审查 F-07）：
   * HEIC 解码 / 视频抽帧用；超时 kill 子进程并等待退出，防止卡死任务永久占住队列槽位。
   * 正常解码/抽帧为秒级~10 秒级，60s 为保守上限，不会误杀正常任务。
   */
  ffmpegTimeoutMs: 60_000,

  /**
   * FFprobe 子进程超时（毫秒，修复审查 F-07）：读元数据/尺寸用；卡死直接 kill。
   *
   * 30s → 5s（2026-11-05）：实测 60 个随机视频 p99 = 959ms、max = 959ms，而首扫时
   * 观察到个别 `*_HEVC.MOV` 会让 ffprobe 卡满 30 秒才被 kill。万级视频首扫时哪怕
   * 1% 卡死（约 100 个），30s 超时下也要多花 5-6 分钟、5% 则半小时。
   * 5s 对正常文件仍是 5 倍余量，超时的文件本来也读不出元数据，退回「无 UUID」处理即可。
   */
  ffprobeTimeoutMs: 5_000,

  /** 分页默认每页条数 */
  pageSize: 100,

  /** 扫描上限（调试/验证用）：>0 时只扫描前 N 个文件；0 = 全量 */
  scanLimit: Number(process.env.SCAN_LIMIT ?? 0),

  /**
   * 热监听派发扫描的最小间隔（毫秒，0 = 关闭闸门）。
   *
   * 防抖只能合并「静默前」的那一波事件；同步下载/手动拷贝持续写入时，事件一波接
   * 一波，扫描会一轮接一轮连着跑（每轮都是全库遍历 + stat）。给个下限后节奏可控。
   * 只约束 watcher 自己派发的扫描，手动/导入扫描不受影响。
   */
  scanMinIntervalMs: Number(process.env.SCAN_MIN_INTERVAL_MS ?? 5000),

  /**
   * 导入归置期间派发周期扫描的最小「新增文件数」（0 = 关闭周期扫描）。
   *
   * 两个阈值是「且」的关系：时间控节奏，文件数只防「一两个文件也扫一轮全库」。
   * 单看文件数会被快盘绕过（几秒触发一次，照片墙反复重建）；单看时间又会做无用扫描。
   */
  importScanEveryFiles: Number(process.env.IMPORT_SCAN_EVERY_FILES ?? 100),

  /**
   * 导入归置期间两次周期扫描的最小间隔（毫秒）。
   *
   * 20 秒是「首图尽快出现」与「别和拷贝抢 IO」之间的折中：60 秒意味着用户对着空墙
   * 等一分钟，边导边看的意义就没了；太密则每轮全库遍历会和 fs.cp 争盘。
   */
  importScanMinIntervalMs: Number(process.env.IMPORT_SCAN_MIN_INTERVAL_MS ?? 20_000),

  /**
   * 单文件上传大小上限（字节），供「导入本地目录」的远程上传使用。
   * 0 = 不限（默认）；可用 MAX_UPLOAD_BYTES 覆盖，防止误传超大文件。
   * ⚠️ 「不限」在 index.ts 里必须显式转成 Infinity（不能传 undefined，否则
   *   @fastify/multipart 会回落到 Fastify bodyLimit 1 MiB，正常照片都会 413）。
   */
  maxUploadBytes: Number(process.env.MAX_UPLOAD_BYTES ?? 0),

  /**
   * 详情大图缓存（thumbs/detail）的保留期（天）—— **仅作为「新建照片库」的初始值**。
   *
   * 为什么只治理 detail、不碰 grid：
   *   - detail 实测中位 500 KB、平均 660 KB、最大 2.3 MB（lib1 抽样），是两档里唯一「能长胖」的；
   *   - grid 平均 40 KB，全库一万张才 400 MB 出头，删了重生成的 CPU 成本远大于省下的空间。
   *
   * 判据是「最后一次打开过」（路由命中缓存时 utimes 刷新 mtime），不是「最后一次生成」：
   * 一张两年前拍的照片如果天天看，就不该被清掉。0 = 永不自动清理。
   *
   * 2026-12-09 起改为**按库配置**：真正的值存在 meta.db 的 libraries.detail_cache_days，
   * 在「照片库管理 › 库卡片 › 详情大图缓存」里改，运行期实时生效。本字段只在建库时决定
   * 列初始值（以及 meta.db 尚未就绪时的兜底），改环境变量不会影响已有库。
   */
  detailCacheDays: Number(process.env.DETAIL_CACHE_DAYS ?? 90),
}
