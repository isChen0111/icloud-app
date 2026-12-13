/**
 * 来源 / 类型判定与筛选参数单测（2026-12-05，照片墙筛选 + 云端对齐检查的基础）
 *
 * 这里钉住三条口径：
 *   ① `assets.source` 由路径首段派生，历史库根直放的文件算 icloud（不能变成「两边都不算」）；
 *   ② 来源筛选参数只有 all / icloud / import，非法值必须报错而不是静默回退；
 *   ③ 类型筛选参数只有 all / photo / video / live，与来源是两个独立维度（AND 联动）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { parseSourceParam, parseTypeParam, sourceOfRelPath } from './path.js'

test('sourceOfRelPath：icloud 与 import 两棵子树（反斜杠/正斜杠都认）', () => {
  assert.equal(sourceOfRelPath('icloud\\2026\\08\\14\\IMG_1.HEIC'), 'icloud')
  assert.equal(sourceOfRelPath('icloud/2026/08/14/IMG_1.HEIC'), 'icloud')
  assert.equal(sourceOfRelPath('import\\2026\\08\\14\\IMG_1.HEIC'), 'import')
  assert.equal(sourceOfRelPath('import/2026/08/14/IMG_1.HEIC'), 'import')
})

test('sourceOfRelPath：旧库根直放的文件算 icloud，不当成「第三种来源」', () => {
  assert.equal(sourceOfRelPath('2024/09/13/IMG_0001.HEIC'), 'icloud')
  assert.equal(sourceOfRelPath('import_backup/2024/09/13/A.HEIC'), 'icloud')
})

test('sourceOfRelPath：import 单段目录也算导入', () => {
  assert.equal(sourceOfRelPath('import'), 'import')
})

test('parseSourceParam：缺省 / 空串 / all = 全部', () => {
  assert.deepEqual(parseSourceParam(undefined), {})
  assert.deepEqual(parseSourceParam(''), {})
  assert.deepEqual(parseSourceParam('all'), {})
})

test('parseSourceParam：合法值原样返回', () => {
  assert.deepEqual(parseSourceParam('icloud'), { source: 'icloud' })
  assert.deepEqual(parseSourceParam('import'), { source: 'import' })
})

test('parseSourceParam：非法值报错（不静默回退，否则会像「筛选没数据」）', () => {
  assert.ok(parseSourceParam('icloudd').error)
  assert.ok(parseSourceParam('ICLOUD').error)
})

test('parseTypeParam：缺省 / 空串 / all = 全部', () => {
  assert.deepEqual(parseTypeParam(undefined), {})
  assert.deepEqual(parseTypeParam(''), {})
  assert.deepEqual(parseTypeParam('all'), {})
})

test('parseTypeParam：实况 / 视频 / 图片三个合法值原样返回', () => {
  assert.deepEqual(parseTypeParam('live'), { type: 'live' })
  assert.deepEqual(parseTypeParam('video'), { type: 'video' })
  assert.deepEqual(parseTypeParam('photo'), { type: 'photo' })
})

test('parseTypeParam：非法值报错，不做「未知类型当照片」的猜测', () => {
  // 猜错会把「筛选没生效」伪装成「筛选有结果」，比直接报错更难排查
  assert.ok(parseTypeParam('image').error)
  assert.ok(parseTypeParam('PHOTO').error)
  assert.ok(parseTypeParam('live_photo').error)
})

test('来源与类型互不牵连：各自解析，组合由调用方按 AND 拼', () => {
  // 两个都是「全部」时，调用方一个条件都不拼 —— 行为与未引入筛选时一致
  assert.deepEqual({ ...parseSourceParam('all'), ...parseTypeParam('all') }, {})
  // 两个都给了：各拿各的，顺序无关
  assert.deepEqual(
    { ...parseSourceParam('icloud'), ...parseTypeParam('live') },
    {
      source: 'icloud',
      type: 'live',
    },
  )
})
