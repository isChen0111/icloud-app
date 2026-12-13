/**
 * 让出事件循环（阶段 2-5）
 *
 * 项目里有三处「纯同步的长循环」（扫描入库、批量导入、磁盘占用统计）都需要
 * 周期性让出一次事件循环，否则整库遍历期间 HTTP 请求全堵住（R-19 就是这么来的）。
 * 抽出前的写法是每个文件各写一个 `new Promise(r => setImmediate(r))`，
 * 语义一样但没人说得清「隔多少条让一次」——阈值散落在各处的魔法数字里。
 */

/** 让出一次事件循环：把控制权交回 libuv，让排队的 HTTP/IO 回调先跑 */
export function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

/**
 * 每处理 `every` 条让出一次。
 *
 * @param index 已处理条数（从 1 开始计数时最直观：第 every、2×every… 条之后让出）
 * @param every 间隔；`<= 0` 表示不让出（调试/小批量时用）
 *
 * 用取模而不是「每批攒进数组再统一 await」：调用方大多是 `for` 循环里就地 await，
 * 取模式写法可以原地改，不必调整循环结构（改结构的地方越多，行为越容易漂）。
 */
export async function yieldEvery(index: number, every: number): Promise<void> {
  if (every <= 0) return
  if (index % every !== 0) return
  await yieldToEventLoop()
}
