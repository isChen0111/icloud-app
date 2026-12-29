/**
 * 测试专用：把同步子进程守卫（process guard）的默认系统调用替换为「进程表为空」。
 *
 * 为什么需要：
 *   startSync / deleteLibraryFlow 为了防孤儿会调用 `listProcessesDefault()`，
 *   在 Windows 上这会 spawn 一个 PowerShell 去查 Win32_Process。单元/路由测试
 *   并不需要读真实系统进程表；在 CI（尤其是 Windows GitHub runner）上 PowerShell
 *   可能超过 15 秒超时，导致一批本来和进程清理无关的测试全部 409 / 失败。
 *
 * 用法：在测试文件顶层 `beforeEach(stubNoResidualSyncProcessesForTest)`，
 * 需要模拟残留进程的用例再自行 `setSyncProcessGuardDefaultDepsForTest(...)` 覆盖，
 * `afterEach(resetSyncProcessGuardForTest)` 恢复。
 */
import { setSyncProcessGuardDefaultDepsForTest } from '../icloudpd/syncProcessGuard.js'

export function stubNoResidualSyncProcessesForTest(): void {
  setSyncProcessGuardDefaultDepsForTest({
    listProcesses: () => ({ ok: true, processes: [] }),
    killProcessTree: () => true,
    sleep: () => {},
  })
}
