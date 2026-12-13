/**
 * 请求来源判定单测（2026-12-05，「本机迁移」只对回环地址开放）
 *
 * 这组用例钉的是「什么算本机」的边界：漏判 = 远程访客能读/删主机文件；
 * 误判 = 本机用户被自己的功能挡住。两种错误都要防，所以正反用例都在。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { isLocalRequest, isLoopbackAddress, resolveClientAddress } from './net.js'

test('IPv4 / IPv6 回环三种写法都算本机', () => {
  assert.equal(isLoopbackAddress('127.0.0.1'), true)
  assert.equal(isLoopbackAddress('::1'), true)
  assert.equal(isLoopbackAddress('0:0:0:0:0:0:0:1'), true)
})

test('IPv4-mapped IPv6（Node 双栈监听的实际写法）算本机', () => {
  // Windows 上 request.socket.remoteAddress 常见 `::ffff:127.0.0.1`，
  // 只认 '127.0.0.1' 会把自己的请求全部判成远程
  assert.equal(isLoopbackAddress('::ffff:127.0.0.1'), true)
  assert.equal(isLoopbackAddress('::FFFF:127.0.0.1'), true)
})

test('127.0.0.0/8 整段都算本机，不只是 .0.1', () => {
  assert.equal(isLoopbackAddress('127.0.0.2'), true)
  assert.equal(isLoopbackAddress('127.1.2.3'), true)
})

test('带 scope id 的 IPv6 回环算本机', () => {
  assert.equal(isLoopbackAddress('::1%lo0'), true)
})

test('局域网 / 公网地址一律不算本机', () => {
  assert.equal(isLoopbackAddress('192.168.0.100'), false)
  assert.equal(isLoopbackAddress('10.0.0.5'), false)
  assert.equal(isLoopbackAddress('172.16.3.4'), false)
  assert.equal(isLoopbackAddress('169.254.71.71'), false)
  assert.equal(isLoopbackAddress('::ffff:192.168.0.100'), false)
  assert.equal(isLoopbackAddress('2001:db8::1'), false)
})

test('缺省 / 空串 / 域名一律按「不是本机」处理（采信保守方向）', () => {
  // 拿不到地址时宁可拒绝：本机用户点不动会被后端文案提示，远程放行则是数据风险
  assert.equal(isLoopbackAddress(undefined), false)
  assert.equal(isLoopbackAddress(null), false)
  assert.equal(isLoopbackAddress(''), false)
  assert.equal(isLoopbackAddress('   '), false)
  assert.equal(isLoopbackAddress('localhost'), false)
})

test('长相相似但不是回环的字符串不能被放过', () => {
  // 前缀匹配写法（startsWith('127.')）会把这几个也放行，必须是完整的四段判定
  assert.equal(isLoopbackAddress('127.0.0.1.evil.com'), false)
  assert.equal(isLoopbackAddress('1270.0.0.1'), false)
  assert.equal(isLoopbackAddress('127.0.0'), false)
  assert.equal(isLoopbackAddress('127.0.0.1:8899'), false)
})

test('代理链：对端是回环时取 XFF 最后一段（Vite dev 代理的真实场景）', () => {
  // 局域网设备访问 --host 的 5173，Vite 转发到 127.0.0.1:8899：
  // 后端看到的对端是回环，但 XFF 里带着真实来源，不处理就会把远程判成本机
  assert.equal(resolveClientAddress('127.0.0.1', '192.168.0.50'), '192.168.0.50')
  assert.equal(resolveClientAddress('::1', ['192.168.0.50']), '192.168.0.50')
  assert.equal(
    isLocalRequest({
      socket: { remoteAddress: '127.0.0.1' },
      headers: { 'x-forwarded-for': '192.168.0.50' },
    }),
    false,
  )
})

test('代理链：XFF 有多段时取最后一段，左侧可被客户端伪造', () => {
  // 客户端自己塞 '127.0.0.1' 在前，代理把自己的对端地址追加在后面
  assert.equal(resolveClientAddress('::1', '127.0.0.1, 192.168.0.50'), '192.168.0.50')
})

test('远程直连时忽略 XFF（对端不是回环，头谁都能伪造）', () => {
  assert.equal(resolveClientAddress('192.168.0.50', '127.0.0.1'), '192.168.0.50')
  assert.equal(
    isLocalRequest({
      socket: { remoteAddress: '192.168.0.50' },
      headers: { 'x-forwarded-for': '127.0.0.1' },
    }),
    false,
  )
})

test('本机直连 / 本机经代理都算本机', () => {
  assert.equal(isLocalRequest({ socket: { remoteAddress: '127.0.0.1' }, headers: {} }), true)
  assert.equal(
    isLocalRequest({ socket: { remoteAddress: '::1' }, headers: { 'x-forwarded-for': '127.0.0.1' } }),
    true,
  )
  assert.equal(isLocalRequest({ socket: { remoteAddress: '::ffff:127.0.0.1' }, headers: {} }), true)
})

test('对端缺失且无 XFF → 不是本机（保守）', () => {
  assert.equal(isLocalRequest({ socket: {}, headers: {} }), false)
})
