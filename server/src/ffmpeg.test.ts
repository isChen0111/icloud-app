/**
 * FFmpeg/FFprobe 子进程超时逻辑单元测试（修复审查 F-07）。
 *
 * 用 process.execPath（node）模拟任意"可执行文件"：
 * - 正常用例：子进程立即输出并退出 → 应 resolve 且不误杀；
 * - 超时用例：子进程挂起（setInterval 不退出）→ 到点应被 kill、reject 且消息带 "timed out"。
 * 生产路径（runFfmpeg/ffprobeJson）同用 runProcess，因此此处直接验证 runProcess。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { explainExitCode, runProcess } from './ffmpeg.js'

test('explainExitCode：0xC0000135（无符号 / 有符号）→ 提示缺依赖 DLL', () => {
  for (const code of [0xc0000135, 0xc0000135 - 0x100000000]) {
    const msg = explainExitCode(code)
    assert.ok(msg, `code=${code} 应被识别`)
    assert.match(msg, /0xC0000135/)
    assert.match(msg, /\.dll/)
  }
})

test('explainExitCode：其它退出码 → null（仍走原始报错）', () => {
  assert.equal(explainExitCode(1), null)
  assert.equal(explainExitCode(0), null)
  assert.equal(explainExitCode(3221225477), null) // 0xC0000005 访问越界，不是缺 DLL
})

test('runProcess：子进程正常完成 → resolve stdout，不误杀', async () => {
  const out = await runProcess(process.execPath, ['-e', "console.log('hello')"], {
    collectStdout: true,
    timeoutMs: 5_000,
  })
  assert.equal(out.trim(), 'hello')
})

test('runProcess：子进程挂起 → 超时 kill + reject，消息带 timed out', async () => {
  await assert.rejects(
    runProcess(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      collectStdout: false,
      timeoutMs: 300,
    }),
    /timed out after 300ms and was killed/,
  )
})

/**
 * 超时消息必须带「在哪个文件上卡住」。
 *
 * 首扫时这条告警会连着刷十几条，只写 `ffprobe.exe 超过 5000ms` 的话，
 * 拿到日志的人无法定位是哪几个文件（同目录里几百个同型 `*_HEVC.MOV`）。
 * 这条用例把 label 钉在报错文本里，避免以后重构掉。
 */
test('runProcess：带 label 时超时消息里能看出是哪个文件', async () => {
  await assert.rejects(
    runProcess(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      collectStdout: false,
      timeoutMs: 300,
      label: 'icloud/2025/07/05/IMG_0647_HEVC-3316281.MOV',
    }),
    /timed out after 300ms and was killed \[icloud\/2025\/07\/05\/IMG_0647_HEVC-3316281\.MOV\]/,
  )
})
