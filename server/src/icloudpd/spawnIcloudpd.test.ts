/**
 * icloudpd 统一启动入口单测：
 * - 启动规格：Windows 经 Job Object runner 代启，其他平台直接启动；
 * - Windows 集成：父进程被强杀（TerminateProcess）后，子进程树必须被 Job Object 一并终止。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { buildIcloudpdLaunchSpec } from './spawnIcloudpd.js'
import { config } from '../config.js'

test('buildIcloudpdLaunchSpec：Windows 经 Job Object runner 代启并透传参数', () => {
  const spec = buildIcloudpdLaunchSpec(['--username', 'a@b.com', '--directory', 'F:\\照片 库\\icloud'], {
    platform: 'win32',
    parentPid: 4321,
    icloudpdExe: 'C:\\vendor\\icloudpd.exe',
    jobRunnerExe: 'C:\\vendor\\icloudpd-job-runner.exe',
  })
  assert.equal(spec.exe, 'C:\\vendor\\icloudpd-job-runner.exe')
  assert.deepEqual(spec.args, [
    '--parent-pid',
    '4321',
    '--',
    'C:\\vendor\\icloudpd.exe',
    '--username',
    'a@b.com',
    '--directory',
    'F:\\照片 库\\icloud',
  ])
})

test('buildIcloudpdLaunchSpec：非 Windows 直接启动 icloudpd', () => {
  const spec = buildIcloudpdLaunchSpec(['--username', 'a@b.com'], {
    platform: 'linux',
    parentPid: 4321,
    icloudpdExe: '/opt/icloudpd',
    jobRunnerExe: '/opt/runner.exe',
  })
  assert.equal(spec.exe, '/opt/icloudpd')
  assert.deepEqual(spec.args, ['--username', 'a@b.com'])
})

test(
  'Windows Job Object：父 Node 被强杀后，icloudpd 子进程树自动退出',
  { skip: process.platform !== 'win32' },
  async () => {
    assert.equal(
      fs.existsSync(config.icloudpdJobRunnerExe),
      true,
      '缺少 icloudpd-job-runner.exe（检查 postinstall）',
    )
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'job-runner-test-'))
    const childScript = path.join(dir, 'child.cjs')
    const parentScript = path.join(dir, 'parent.cjs')
    const childPidFile = path.join(dir, 'child.pid')
    fs.writeFileSync(
      childScript,
      [
        "const fs = require('node:fs')",
        'fs.writeFileSync(process.argv[2], String(process.pid))',
        'setInterval(() => {}, 1000)',
      ].join('\n'),
    )
    fs.writeFileSync(
      parentScript,
      [
        "const { spawn } = require('node:child_process')",
        'const [runner, childScript, pidFile] = process.argv.slice(2)',
        "const child = spawn(runner, ['--parent-pid', String(process.pid), '--', process.execPath, childScript, pidFile], { stdio: 'ignore', windowsHide: true })",
        'setInterval(() => {}, 1000)',
      ].join('\n'),
    )

    const parent = spawn(
      process.execPath,
      [parentScript, config.icloudpdJobRunnerExe, childScript, childPidFile],
      {
        stdio: 'ignore',
        windowsHide: true,
      },
    )
    let childPid: number | null = null
    try {
      for (let i = 0; i < 100 && childPid === null; i++) {
        if (fs.existsSync(childPidFile)) {
          const raw = fs.readFileSync(childPidFile, 'utf8').trim()
          if (raw) childPid = Number(raw)
          break
        }
        await new Promise((r) => setTimeout(r, 50))
      }
      assert.ok(childPid && childPid > 0, '子进程未启动（未写出 PID 文件）')
      process.kill(parent.pid!, 'SIGKILL')

      let alive = true
      for (let i = 0; i < 60; i++) {
        try {
          process.kill(childPid, 0)
        } catch {
          alive = false
          break
        }
        await new Promise((r) => setTimeout(r, 50))
      }
      assert.equal(alive, false, '父 Node 被强杀后，Job Object 应自动杀死子进程')
    } finally {
      try {
        process.kill(parent.pid!, 'SIGKILL')
      } catch {
        // 已退出
      }
      if (childPid) {
        try {
          process.kill(childPid, 'SIGKILL')
        } catch {
          // 已退出
        }
      }
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  },
)
