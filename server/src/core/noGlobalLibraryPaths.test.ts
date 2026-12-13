/**
 * 守卫：非测试代码里不许再出现「全局库路径」的旁路（阶段 3-5 判定线）
 *
 * 为什么用测试当守卫，而不是写进文档约定：
 *   约定靠人记，检查靠机器。这一条如果破了，症状非常隐蔽——两个库互相写对方的
 *   缓存、切库后扫描还在旧库跑、删库把新库的文件删了。这些都不会在启动时报错，
 *   只会在某个用户抱怨「照片怎么没了」时才暴露。
 *
 * 允许的写法只有一种：`libraryPaths()`（core/libraryRuntime.ts）。
 * 想改当前库，走 `applyLibrary()` / `resetLibrary()`，别处不许直接赋值字段。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/** 项目里唯一允许「写」库路径的文件（它本身就是那份状态的看门人） */
const RUNTIME_FILE = path.join(SRC, 'core', 'libraryRuntime.ts')

/** 被禁掉的三个老字段（阶段 3-3 的投影，3-5 已拆） */
const BANNED = ['config.libraryRoot', 'config.cacheDir', 'config.dbPath']

/**
 * 去掉注释后再匹配，只留真正的代码。
 *
 * 逐行状态机：跨行块注释与双斜杠行注释都抹成空格；字符串里出现的双斜杠会误伤，
 * 但那最多让守卫更严（把注释掉的写法当代码）——不会漏判，方向是对的。
 * 不需要做到 AST 级精确：这里只回答「这行代码里有没有出现那三个字段」。
 */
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

/** 递归收集 src 下的非测试 TS 文件 */
function sourceFiles(dir = SRC): string[] {
  const out: string[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...sourceFiles(abs))
      continue
    }
    if (!entry.name.endsWith('.ts')) continue
    if (entry.name.endsWith('.test.ts')) continue
    out.push(abs)
  }
  return out
}

test('3-5：非测试代码零命中 config.libraryRoot / cacheDir / dbPath', () => {
  const hits: string[] = []
  for (const file of sourceFiles()) {
    const code = stripComments(fs.readFileSync(file, 'utf8'))
    for (const banned of BANNED) {
      if (code.includes(banned)) hits.push(`${path.relative(SRC, file)} → ${banned}`)
    }
  }
  assert.deepEqual(hits, [], `库路径只剩 libraryPaths() 一个入口，以下位置还在读旧投影：\n${hits.join('\n')}`)
})

test('3-5：当前库路径只能由 libraryRuntime 自己改写', () => {
  // `libraryPaths().root = x` 这种直接赋值会绕过 applyLibrary 的派生规则
  // （dbPath 与 cacheDir 的联动），是下一轮「串库」事故的温床。
  const offenders: string[] = []
  for (const file of sourceFiles()) {
    if (file === RUNTIME_FILE) continue
    const code = stripComments(fs.readFileSync(file, 'utf8'))
    if (/libraryPaths\(\)\s*\.\s*(root|cacheDir|dbPath|cookieDir|libraryId)\s*=(?!=)/.test(code)) {
      offenders.push(path.relative(SRC, file))
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `不许直接改运行时字段，请用 applyLibrary/resetLibrary/overridePathsForTest：\n${offenders.join('\n')}`,
  )
})

test('3-5：config 里确实没有那三个字段（防止有人手滑加回来）', async () => {
  const { config } = await import('../config.js')
  const c = config as unknown as Record<string, unknown>
  for (const key of ['libraryRoot', 'cacheDir', 'dbPath']) {
    assert.equal(key in c, false, `config.${key} 不应存在（库路径归 core/libraryRuntime.ts）`)
  }
})
