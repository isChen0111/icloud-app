/**
 * 分层依赖方向守卫测试
 *
 * 这里不是测运行行为，而是把架构约束变成提交前闸门能拦住的回归测试：
 * 技术能力层（scanner / media）不得反向 import 业务模块；抽出的纯技术小件
 * 不得重新带业务依赖。若未来确实需要例外，先在 reviews/设计里讨论并更新本测试，
 * 不要直接绕过。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const srcRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const BUSINESS_DIRS = ['assets', 'import', 'migrate', 'icloudpd', 'clouddiff', 'libraries', 'routes'] as const

function walkTs(dirRel: string): string[] {
  const absDir = path.join(srcRoot, dirRel)
  if (!fs.existsSync(absDir)) return []
  const out: string[] = []
  for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
    const rel = path.posix.join(dirRel, entry.name)
    if (entry.isDirectory()) out.push(...walkTs(rel))
    else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) out.push(rel)
  }
  return out
}

/** 提取一个源文件里的相对 import 说明符（不解析非相对模块与测试文件） */
function relativeImportsOf(relFile: string): string[] {
  const text = fs.readFileSync(path.join(srcRoot, relFile), 'utf8')
  const specs: string[] = []
  const pattern = /(?:from\s+|import\s*\(\s*)['"]([^'"]+)['"]/g
  for (const match of text.matchAll(pattern)) {
    const spec = match[1]
    if (spec.startsWith('.')) specs.push(spec)
  }
  return specs
}

/** 把相对说明符解析成 `server/src` 下的模块路径（去掉 .js 后缀） */
function resolveImport(fromRelFile: string, spec: string): string {
  const fromDir = path.posix.dirname(fromRelFile.replace(/\\/g, '/'))
  return path.posix.normalize(path.posix.join(fromDir, spec)).replace(/\.js$/, '')
}

function isUnder(target: string, dir: string): boolean {
  return target === dir || target.startsWith(`${dir}/`)
}

function offenders(files: string[], forbiddenDirs: readonly string[]): string[] {
  const hits: string[] = []
  for (const file of files) {
    for (const spec of relativeImportsOf(file)) {
      const target = resolveImport(file, spec)
      if (forbiddenDirs.some((dir) => isUnder(target, dir))) {
        hits.push(`${file}: ${spec} → ${target}`)
      }
    }
  }
  return hits
}

test('技术能力层 scanner 不反向 import 业务模块', () => {
  assert.deepEqual(offenders(walkTs('scanner'), BUSINESS_DIRS), [])
})

test('共享 media 能力不依赖业务模块或 scanner', () => {
  assert.deepEqual(offenders(walkTs('media'), [...BUSINESS_DIRS, 'scanner']), [])
})

test('core/fsOps.ts 只依赖 Node 内置模块，不反向依赖项目业务', () => {
  const specs = relativeImportsOf('core/fsOps.ts')
  assert.deepEqual(specs, [], `core/fsOps.ts 不应有相对 import，实际：${specs.join(', ')}`)
})

test('db/duplicateMarks.ts 只依赖 db 层内部模块', () => {
  const hits = relativeImportsOf('db/duplicateMarks.ts')
    .map((spec) => resolveImport('db/duplicateMarks.ts', spec))
    .filter((target) => !isUnder(target, 'db'))
  assert.deepEqual(hits, [], `db/duplicateMarks.ts 不应反向依赖 db 之外：${hits.join(', ')}`)
})

test('scanner 之外的非测试代码只能经 scanner/facade.ts 使用扫描、监听与删除入口', () => {
  const guarded = new Set([
    'scanner/index',
    'scanner/reconcile',
    'scanner/watcher',
    'scanner/registrationPump',
  ])
  const hits: string[] = []
  for (const file of walkTs('.')) {
    if (isUnder(file, 'scanner')) continue
    for (const spec of relativeImportsOf(file)) {
      const target = resolveImport(file, spec)
      if (guarded.has(target)) hits.push(`${file}: ${spec} → ${target}`)
    }
  }
  assert.deepEqual(hits, [], `业务代码不得绕过 scanner/facade.ts：${hits.join('; ')}`)
})

test('icloudpd 云端删除适配不反向依赖业务模块', () => {
  const adapterFiles = ['icloudpd/cloudDelete.ts', 'icloudpd/deleteList.ts', 'icloudpd/deleteArgs.ts']
  const businessDirs = BUSINESS_DIRS.filter((dir) => dir !== 'icloudpd')
  assert.deepEqual(offenders(adapterFiles, businessDirs), [])
})

test('migrate 不反向依赖其他业务模块（只调用技术能力与 icloudpd 适配）', () => {
  assert.deepEqual(offenders(walkTs('migrate'), ['assets', 'import', 'clouddiff', 'libraries', 'routes']), [])
})

test('assets/dto.ts 保持纯数据转换，不依赖其他业务模块或 scanner', () => {
  assert.deepEqual(offenders(['assets/dto.ts'], [...BUSINESS_DIRS, 'scanner']), [])
})

test('icloudpd/sync.ts 不直接依赖其他业务模块（启动互斥经 core/jobs 守卫，领域层租约兜底）', () => {
  assert.deepEqual(
    offenders(['icloudpd/sync.ts'], ['assets', 'import', 'clouddiff', 'migrate', 'libraries', 'routes']),
    [],
  )
})

test('libraries/counts.ts 不直接读取业务任务状态（状态 token 经 core/jobs 统一读取）', () => {
  assert.deepEqual(offenders(['libraries/counts.ts'], [...BUSINESS_DIRS, 'scanner']), [])
})

test('libraries/deleteFlow.ts 只经各领域 index.ts 公开入口清理运行时', () => {
  const domains = ['migrate', 'import', 'clouddiff'] as const
  const hits = relativeImportsOf('libraries/deleteFlow.ts')
    .map((spec) => resolveImport('libraries/deleteFlow.ts', spec))
    .filter((target) => domains.some((domain) => isUnder(target, domain) && target !== `${domain}/index`))
  assert.deepEqual(hits, [], `删库流程不得引用领域内部模块：${hits.join(', ')}`)
})

test('routes/auth.ts 不直接读取云端对齐或同步状态（登录启动互斥经 core/jobs 守卫）', () => {
  const hits = relativeImportsOf('routes/auth.ts')
    .map((spec) => resolveImport('routes/auth.ts', spec))
    .filter((target) => isUnder(target, 'clouddiff') || target === 'icloudpd/sync')
  assert.deepEqual(hits, [], `认证路由不得直接依赖云端对齐/同步运行时：${hits.join(', ')}`)
})
