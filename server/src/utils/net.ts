/**
 * 请求来源判定：本机 还是 局域网另一台设备
 *
 * 为什么需要：应用监听 0.0.0.0，局域网内任何设备都能打开页面。而「本机迁移」
 * 这条路径是「后端直读本机文件系统」——远程访客填的绝对路径解析到的是**运行后端
 * 那台机器**的磁盘，勾了「导入后删除源文件」还会删主机上的文件。所以必须能区分
 * 「浏览器就跑在这台机器上」与「别的设备隔着网页在操作」。
 *
 * 只认 TCP 对端地址（`request.socket.remoteAddress`），**不看 `X-Forwarded-For`**：
 * 本项目没有开 `trustProxy`，那个头任何客户端都能伪造，拿它判断等于没判断。
 * 将来真上反向代理（对端变成回环），需要在配置层显式引入可信代理再改这里。
 */

/** 精确匹配的回环写法（IPv4 / IPv6 / IPv4-mapped） */
const LOOPBACK = new Set(['127.0.0.1', '::1', '0:0:0:0:0:0:0:1'])

/**
 * 是否为回环地址。
 *
 * 覆盖三种实际会遇到的形态：
 *   ① `127.0.0.1` / `::1`：最常见；
 *   ② `::ffff:127.0.0.1`：Node 双栈监听时 IPv4 连接常被映射成这种写法；
 *   ③ `127.0.0.x`：`127.0.0.0/8` 整段都是回环，不只有 `.0.1`。
 */
/**
 * 解析「真实的客户端地址」。
 *
 * 只在**对端是回环**时才看 `X-Forwarded-For` —— 说明请求经过了跑在本机上的代理
 * （典型是 Vite dev server 的 `/api` 代理：它转发到 127.0.0.1:8899，后端看到的对端
 * 就变成了回环，远程访客会被误判成本机）。这种情况取 XFF 的**最后一段**：
 * 那一段由最近一跳代理追加，左侧可能是客户端自己塞进去的。
 *
 * 远程直连后端时对端不是回环，XFF 一律忽略（任何人 curl 都能伪造这个头）。
 */
export function resolveClientAddress(
  socketAddr: string | null | undefined,
  forwardedFor?: string | string[] | null,
): string {
  const peer = (socketAddr ?? '').trim()
  if (!isLoopbackAddress(peer)) return peer
  const raw = Array.isArray(forwardedFor) ? forwardedFor.join(',') : forwardedFor
  if (!raw) return peer
  const last = raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
    .pop()
  return last ?? peer
}

/** Fastify 请求所需的最小结构（便于单测直接传普通对象） */
export interface RequestLike {
  socket: { remoteAddress?: string | null }
  headers: Record<string, string | string[] | undefined>
}

/**
 * 这次请求是否来自「本机」。
 *
 * 用途：只有本机才允许「本机迁移」——它读的是后端所在机器的磁盘。
 */
export function isLocalRequest(req: RequestLike): boolean {
  return isLoopbackAddress(resolveClientAddress(req.socket.remoteAddress, req.headers['x-forwarded-for']))
}

export function isLoopbackAddress(addr: string | null | undefined): boolean {
  if (!addr) return false
  const a = addr.trim().toLowerCase()
  if (LOOPBACK.has(a)) return true
  // IPv6 回环带 scope id 的写法（::1%lo0）：仍属本机
  if (a.startsWith('::1%')) return true
  const v4 = a.startsWith('::ffff:') ? a.slice(7) : a
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(v4)
}
