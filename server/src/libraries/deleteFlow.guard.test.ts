/**
 * 删库清理纪律守卫（2026-12-18）
 *
 * 约定靠人记迟早会漏：新增按库状态/队列/外部进程后忘记接入 deleteFlow，
 * 不会在编译期报错，只会在真实删库时留下状态残留或在途任务写回目录。
 * 因此用静态测试当护栏：
 *   1. 全仓生产代码里所有 `export function dispose<X>(libraryId...)` 都必须被
 *      libraries/deleteFlow.ts 调用；
 *   2. 现有的关闭/取消/等待/释放顺序不能悄悄从 deleteFlow 消失。
 *
 * 新增按库资源时的做法：按 `dispose<X>(libraryId)` 命名导出，并接入 deleteFlow.ts
 * （同时把忙碌判断加入 core/jobs.ts 的 BUSY 表）。
 *
 * 允许经公开清理入口间接调用（如 `scanner/facade.ts` 的 `disposeLibraryScan`
 * 转调 `disposeScanLibrary`）：必须在下方 allowlist 中显式登记入口名，且入口函数
 * 实现与 deleteFlow 调用两处都要能静态对上，新函数默认仍要求直接接入。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DELETE_FLOW = path.join(SRC, 'libraries', 'deleteFlow.ts')

/**
 * 显式登记「经公开清理入口间接调用」的 dispose 函数 → 入口函数名。
 * 入口必须被 deleteFlow 调用，且其实现内部确实调用了对应 dispose，任一处缺失都算漏清理。
 */
const VIA_PUBLIC_ENTRY: Record<string, string> = {
  'migrate/state.ts → disposeMigrateState': 'disposeMigrateLibrary',
  'migrate/verdicts.ts → disposeVerdictStore': 'disposeMigrateLibrary',
  'scanner/index.ts → disposeScanLibrary': 'disposeLibraryScan',
  'scanner/state.ts → disposeScanState': 'disposeLibraryScan',
  'icloudpd/sync.ts → disposeSyncRuntime': 'disposeSyncLibrary',
  'icloudpd/state.ts → disposeSyncState': 'disposeSyncLibrary',
  'import/state.ts → disposeImportState': 'disposeImportLibrary',
  'clouddiff/state.ts → disposeCloudDiffState': 'disposeCloudDiffLibrary',
}

function stripComments(source: string): string {
  let inBlock = false
  return source
    .split('\n')
    .map((line) => {
      let out = ''
      let i = 0
      while (i < line.length) {
        if (inBlock) {
          const end = line.indexOf('*/', i)
          if (end === -1) return out
          inBlock = false
          i = end + 2
          continue
        }
        if (line.startsWith('/*', i)) {
          inBlock = true
          i += 2
          continue
        }
        if (line.startsWith('//', i)) break
        out += line[i]
        i++
      }
      return out
    })
    .join('\n')
}

function sourceFiles(dir = SRC): string[] {
  const out: string[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...sourceFiles(abs))
      continue
    }
    if (!entry.name.endsWith('.ts') || entry.name.endsWith('.test.ts')) continue
    out.push(abs)
  }
  return out
}

test('删库守卫：所有按库 dispose<X>(libraryId) 导出都已接入 deleteFlow', () => {
  const deleteFlowCode = stripComments(fs.readFileSync(DELETE_FLOW, 'utf8'))
  const missing: string[] = []
  const discovered: string[] = []
  const files = sourceFiles()
    .filter((file) => file !== DELETE_FLOW)
    .map((file) => ({
      file,
      rel: path.relative(SRC, file).replace(/\\/g, '/'),
      code: stripComments(fs.readFileSync(file, 'utf8')),
    }))

  /** 入口函数必须被 deleteFlow 调用，且实现所在文件内确实调用了对应 dispose */
  function coveredByPublicEntry(entryName: string, disposeName: string): boolean {
    if (!new RegExp(`\\b${entryName}\\s*\\(`).test(deleteFlowCode)) return false
    const entryDef = new RegExp(`export\\s+function\\s+${entryName}\\s*\\(`)
    return files.some(({ code }) => entryDef.test(code) && new RegExp(`\\b${disposeName}\\s*\\(`).test(code))
  }

  for (const { rel, code } of files) {
    const re = /export\s+function\s+(dispose[A-Z]\w*)\s*\(\s*libraryId\b/g
    let m: RegExpExecArray | null
    while ((m = re.exec(code)) !== null) {
      const name = m[1]!
      discovered.push(name)
      const key = `${rel} → ${name}`
      if (new RegExp(`\\b${name}\\s*\\(`).test(deleteFlowCode)) continue
      const entryName = VIA_PUBLIC_ENTRY[key]
      if (entryName && coveredByPublicEntry(entryName, name)) continue
      missing.push(key)
    }
  }

  assert.ok(discovered.length >= 8, `应扫描到现有按库 dispose 函数，实际：${discovered.join(', ')}`)
  assert.deepEqual(
    missing,
    [],
    `以下按库清理函数未被 deleteFlow.ts 调用，请在删除库时释放对应状态：\n${missing.join('\n')}`,
  )
})

test('删库守卫：关键停止/取消/等待/释放调用不能从 deleteFlow 移除', () => {
  const code = stripComments(fs.readFileSync(DELETE_FLOW, 'utf8'))
  const required = [
    'assertIdle',
    'beginLibraryDeletion',
    'stopAuthForLibrary',
    'cancelCloudDiffForLibrary',
    'cancelCloudDelete',
    'cancelImport',
    'stopLibraryWatch',
    'clearThumbnailQueue',
    'waitForLibraryThumbnailIdle',
    'closeDbFor',
    'closeLibraryWatch',
    'disposeCloudDiffLibrary',
    'disposeImportLibrary',
    'forgetLibraryActivation',
    'endLibraryDeletion',
  ]
  const missing = required.filter((name) => !new RegExp(`\\b${name}\\s*\\(`).test(code))
  assert.deepEqual(missing, [], `deleteFlow.ts 缺少必要步骤：${missing.join(', ')}`)
})
