/**
 * 扫描进度状态（内存单例，随服务重启清空）
 *
 * 从 `scanner/index.ts` 迁出（阶段 3-1）：`core/jobs.ts` 要判断「扫描是否在跑」，
 * 而它只该依赖叶子模块。若直接 import `scanner/index.ts`，就会把整条入库流水线
 * （db / metadata / pipeline）拉进 core，也埋下 scanner → jobs → scanner 的环。
 *
 * 数值口径一字未改，`scanner/index.ts` 仍 re-export 这两个符号，老引用不用动。
 */

/** 扫描触发来源 */
export type ScanSource = 'idle' | 'manual' | 'watcher' | 'startup' | 'switch' | 'import' | 'migrate'

/** 扫描进度（内存态，简单够用） */
export const scanProgress = {
  status: 'idle' as 'idle' | 'scanning' | 'done' | 'error',
  /** 本次扫描所属库（0 = 无法判定）；用于按库隔离运行态快照 */
  libraryId: 0,
  /** 本次扫描触发来源：手动 / 热监听 / 启动 / 切库 / 导入 */
  source: 'idle' as ScanSource,
  runId: 0,
  totalFiles: 0,
  scannedFiles: 0,
  assetsFound: 0,
  /**
   * 本轮**新增**入库的资产数（DB 里原本没有这个 file_path）。
   * 用来回答「这次扫描进去了多少」——`assetsFound` 是「本轮处理了多少」（含签名未变
   * 直接跳过的老资产），两者口径不同，别混用。
   * 已知小瑕疵：Windows 下纯大小写改名会让同一物理文件被算 1 个新增（旧行随后被
   * 删除对账清掉，净数量正确）。
   */
  assetsAdded: 0,
  /**
   * 本轮是否真的改动了资产数据（写入/修正资产行，或删除对账删了孤儿）。
   * 与 assetsAdded 不同：同名覆盖修正、配对修正、删除都不算新增，但照片墙需要跟着刷新。
   * 无变化快速通道恒为 false，前端据此避免切库后扫描无变化时重复清空重拉照片墙。
   */
  assetsChanged: false,
  livePairs: 0,
  message: '',
}
