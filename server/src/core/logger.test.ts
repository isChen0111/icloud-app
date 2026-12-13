/**
 * 日志工具测试（阶段 2-4）
 *
 * 这个模块的失败方式很隐蔽：少打一条日志没人会发现，打多了会把 stderr 刷满。
 * 所以这里只钉住四条对外可见的行为：格式、级别门限、`[tag]` 兼容规则、参数格式化。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createLogger, resolveLevel, type LogLevel } from './logger.js'

/** 收集器：把日志行留下来断言，不真的写 stdout */
function collector(): {
  lines: { text: string; level: LogLevel }[]
  sink: (text: string, level: LogLevel) => void
} {
  const lines: { text: string; level: LogLevel }[] = []
  return { lines, sink: (text, level) => lines.push({ text, level }) }
}

test('格式：ISO 时间 + 级别 + 作用域 + 消息', () => {
  const { lines, sink } = collector()
  const log = createLogger('scanner', sink, 'info')
  log.info('开始扫描')
  assert.equal(lines.length, 1)
  assert.match(
    lines[0].text,
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z INFO {2}\[scanner\] 开始扫描$/,
    `实际输出：${lines[0].text}`,
  )
})

test('级别门限：LOG_LEVEL=warn 时 info/debug 不输出，warn/error 输出', () => {
  const { lines, sink } = collector()
  const log = createLogger('db', sink, 'warn')
  log.debug('调试')
  log.info('信息')
  log.warn('警告')
  log.error('错误')
  assert.deepEqual(
    lines.map((l) => l.level),
    ['warn', 'error'],
  )
})

test('LOG_LEVEL=debug 时四条全出；silent 时一条不出', () => {
  const debugCollector = collector()
  const debugLog = createLogger('db', debugCollector.sink, 'debug')
  debugLog.debug('d')
  debugLog.info('i')
  debugLog.warn('w')
  debugLog.error('e')
  assert.equal(debugCollector.lines.length, 4)

  const silentCollector = collector()
  const silentLog = createLogger('db', silentCollector.sink, 'silent')
  silentLog.error('e')
  assert.equal(silentCollector.lines.length, 0)
})

test('迁移期约定：消息自带 [tag] 前缀时用 tag 作作用域，不重复打', () => {
  const { lines, sink } = collector()
  const log = createLogger('app', sink, 'info')
  log.info('[db] assets.source 已回填：3 行')
  assert.match(lines[0].text, /\[db\] assets\.source 已回填：3 行$/)
  assert.ok(!lines[0].text.includes('[app]'), '不应同时出现 logger 作用域')
  assert.ok(!lines[0].text.includes('[db] [db]'), 'tag 只能出现一次')
})

test('参数格式化与 console.log 一致（多参数、对象、占位符）', () => {
  const { lines, sink } = collector()
  const log = createLogger('x', sink, 'info')
  log.info('失败：%s（重试 %d 次）', 'timeout', 3)
  assert.match(lines[0].text, /失败：timeout（重试 3 次）$/)

  log.info('上下文', { id: 7 })
  assert.match(lines[1].text, /上下文 \{ id: 7 \}$/)
})

test('resolveLevel：非法 / 空 / 大小写 / undefined 都退回 info', () => {
  assert.equal(resolveLevel('debug'), 'debug')
  assert.equal(resolveLevel('  WARN '), 'warn')
  assert.equal(resolveLevel('silent'), 'silent')
  assert.equal(resolveLevel('verbose'), 'info')
  assert.equal(resolveLevel(''), 'info')
  assert.equal(resolveLevel(undefined), 'info')
})
