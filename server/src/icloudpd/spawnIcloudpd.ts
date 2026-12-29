/**
 * icloudpd 统一启动入口（所有调用方必须经这里 spawn，不再各自直接 spawn）
 *
 * Windows 上通过 vendor/icloudpd-job-runner.exe（C# + Win32 Job Object）代启：
 *   - Job 设置 JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE；
 *   - 父 Node 进程被 TerminateProcess 强杀（如 tsx watch 重启）时，runner 收到父进程句柄信号，
 *     立即 TerminateJobObject 杀掉整棵 icloudpd 进程树；
 *   - runner 自身被杀 / 崩溃时，Job 句柄关闭，内核自动杀掉 Job 内进程。
 *
 * 这样孤儿进程从根上不会产生；进程表对账（syncProcessGuard）是第二层兜底，负责清扫历史遗留
 * 和 runner 之外启动的进程。非 Windows 平台直接 spawn（项目主要面向 Windows）。
 */
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { config } from '../config.js'

export interface IcloudpdLaunchSpec {
  exe: string
  args: string[]
}

export function buildIcloudpdLaunchSpec(
  args: string[],
  opts: {
    platform?: NodeJS.Platform
    parentPid?: number
    icloudpdExe?: string
    jobRunnerExe?: string
  } = {},
): IcloudpdLaunchSpec {
  const platform = opts.platform ?? process.platform
  const icloudpdExe = opts.icloudpdExe ?? config.icloudpdExe
  if (platform === 'win32') {
    return {
      exe: opts.jobRunnerExe ?? config.icloudpdJobRunnerExe,
      args: [
        '--parent-pid',
        String(opts.parentPid ?? process.pid),
        '--',
        icloudpdExe,
        ...args,
      ],
    }
  }
  return { exe: icloudpdExe, args }
}

export function spawnIcloudpd(args: string[], options: SpawnOptions = {}): ChildProcess {
  const launch = buildIcloudpdLaunchSpec(args)
  return spawn(launch.exe, launch.args, options)
}