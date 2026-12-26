/**
 * 云端对齐检查：对比算法单测
 *
 * 这套规则是「能不能删本地文件」的唯一依据，每一条分支都必须有名字对得上的用例：
 * 同目录判定、同名多份、按字节数配对、实况缺一半、去重后缀、类型键、大小写。
 * 改规则时先看这里。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { baseName, matchCloudDiff, normalizeDir, sizeSuffixOf, type LocalAssetInput } from './match.js'

/** 造一条本地资产（默认普通照片） */
function asset(over: Partial<LocalAssetInput> & { path: string }): LocalAssetInput {
  const filename = over.path.replace(/\\/g, '/').replace(/^.*\//, '')
  return {
    id: over.id ?? 1,
    path: over.path,
    filename: over.filename ?? filename,
    type: over.type ?? 'photo',
    dateTaken: over.dateTaken ?? '2026-08-14T15:02:00+08:00',
    size: over.size ?? 1000,
    mtime: over.mtime ?? 1_700_000_000_000,
    liveVideo: over.liveVideo ?? null,
  }
}

const cloud = (...paths: string[]): { relPath: string }[] => paths.map((relPath) => ({ relPath }))

test('同目录 + 同基名 → 一致，不产生任何待处理项', () => {
  const result = matchCloudDiff(
    [asset({ id: 1, path: 'icloud\\2026\\08\\14\\IMG_4821.HEIC' })],
    cloud('2026/08/14/IMG_4821.HEIC'),
  )
  assert.equal(result.counts.matched, 1)
  assert.equal(result.counts.cloudOnly, 0)
  assert.equal(result.counts.localOnly, 0)
  assert.equal(result.counts.review, 0)
})

test('同名但目录不同 → 各归各的：本地独有 + 云端独有，不当成同一项', () => {
  // 同名不同目录在库里是常态（每台设备的编号都会从 IMG_0001 重新开始），
  // 名字出了目录就没有意义，不能拿别处的同名文件来证明「这份云端还在」。
  const result = matchCloudDiff(
    [asset({ id: 7, path: 'icloud\\2026\\08\\14\\IMG_9.HEIC' })],
    cloud('2026/08/15/IMG_9.HEIC'),
  )
  assert.equal(result.counts.matched, 0, '目录不同就是两个不同的文件')
  assert.equal(result.counts.localOnly, 1, '这个目录下云端没有 → 本地独有（可清理）')
  assert.equal(result.counts.cloudOnly, 1, '云端那份本地没有 → 云端独有')
  assert.equal(result.counts.review, 0, '同名不同目录不是歧义，不进待确认')
})

test('本地同名多份、云端只有一份：按目录各判各的', () => {
  const result = matchCloudDiff(
    [
      asset({ id: 1, path: 'icloud\\2026\\08\\14\\IMG_9.HEIC' }),
      asset({ id: 2, path: 'icloud\\2026\\08\\15\\IMG_9.HEIC' }),
    ],
    cloud('2026/08/14/IMG_9.HEIC'),
  )
  assert.equal(result.counts.matched, 1, '同目录 + 同基名 = 同一项')
  assert.equal(result.counts.localOnly, 1, '08/15 那份云端没有，不该因为 08/14 有同名就进待确认')
  assert.equal(result.groups.localOnly[0].id, 2)
  assert.equal(result.counts.review, 0)
  assert.equal(result.counts.cloudOnly, 0)
})

test('同一目录内云端没有、本地却有两份同名 → 待确认（分不清删了哪一份）', () => {
  const result = matchCloudDiff(
    [
      asset({ id: 11, path: 'icloud\\2026\\08\\14\\IMG_9.HEIC', size: 1000 }),
      asset({ id: 12, path: 'icloud\\2026\\08\\14\\IMG_9-2000.HEIC', size: 2000 }),
    ],
    cloud(),
  )
  assert.equal(result.counts.localOnly, 0, '两份都留着，不能自作主张全清掉')
  assert.equal(result.groups.review[0]?.reason, 'duplicate')
})

test('云端已无同名项 → 进本地独有（可清理），并保留实况配对路径', () => {
  const result = matchCloudDiff(
    [
      asset({
        id: 3,
        path: 'icloud\\2026\\08\\14\\IMG_7.HEIC',
        type: 'live',
        liveVideo: 'icloud\\2026\\08\\14\\IMG_7_HEVC.MOV',
      }),
    ],
    cloud(),
  )
  assert.equal(result.counts.localOnly, 1)
  assert.equal(result.groups.localOnly[0].liveVideo, 'icloud\\2026\\08\\14\\IMG_7_HEVC.MOV')
  assert.equal(result.counts.matched, 0)
})

test('实况两半都在 → 一致（按资产计 1 项，文件数按 2 计）', () => {
  const result = matchCloudDiff(
    [
      asset({
        id: 4,
        path: 'icloud\\2026\\08\\14\\IMG_8.HEIC',
        type: 'live',
        liveVideo: 'icloud\\2026\\08\\14\\IMG_8_HEVC.MOV',
      }),
    ],
    cloud('2026/08/14/IMG_8.HEIC', '2026/08/14/IMG_8_HEVC.MOV'),
  )
  assert.equal(result.counts.matched, 1)
  assert.equal(result.counts.localFiles, 2)
  assert.equal(result.counts.cloudFiles, 2)
  assert.equal(result.counts.localOnly, 0)
})

test('实况只匹配到一半（云端缺视频）→ 待确认，不能整条清理', () => {
  const result = matchCloudDiff(
    [
      asset({
        id: 5,
        path: 'icloud\\2026\\08\\14\\IMG_8.HEIC',
        type: 'live',
        liveVideo: 'icloud\\2026\\08\\14\\IMG_8_HEVC.MOV',
      }),
    ],
    cloud('2026/08/14/IMG_8.HEIC'),
  )
  assert.equal(result.counts.localOnly, 0)
  assert.equal(result.groups.review[0]?.reason, 'live-pair-partial')
  assert.match(result.groups.review[0].note, /配对视频/)
})

test('实况只匹配到一半（云端缺主图）→ 待确认', () => {
  const result = matchCloudDiff(
    [
      asset({
        id: 6,
        path: 'icloud\\2026\\08\\14\\IMG_8.HEIC',
        type: 'live',
        liveVideo: 'icloud\\2026\\08\\14\\IMG_8_HEVC.MOV',
      }),
    ],
    cloud('2026/08/14/IMG_8_HEVC.MOV'),
  )
  assert.equal(result.counts.localOnly, 0)
  assert.equal(result.groups.review[0]?.reason, 'live-pair-partial')
  assert.match(result.groups.review[0].note, /主图/)
})

test('icloudpd 去重后缀 -<字节数> 不参与比对（否则会误判成已删除）', () => {
  const result = matchCloudDiff(
    [asset({ id: 8, path: 'icloud\\2025\\11\\02\\IMG_0644-2233927.HEIC' })],
    cloud('2025/11/02/IMG_0644.HEIC'),
  )
  assert.equal(result.counts.matched, 1)
  assert.equal(result.counts.localOnly, 0)
  assert.equal(baseName('IMG_0644-2233927.HEIC'), 'img_0644')
})

test('大小写与分隔符不敏感（Windows 口径）', () => {
  const result = matchCloudDiff(
    [asset({ id: 9, path: 'icloud\\2026\\08\\14\\IMG_4821.HEIC' })],
    cloud('2026/08/14/img_4821.heic'),
  )
  assert.equal(result.counts.matched, 1)
  assert.equal(normalizeDir('ICLOUD\\2026\\08\\14\\X.HEIC'), 'icloud/2026/08/14')
})

test('云端多出的项 → 云端独有（含目录日期与类型推断）', () => {
  const result = matchCloudDiff(
    [asset({ id: 10, path: 'icloud\\2026\\08\\14\\IMG_1.HEIC' })],
    cloud('2026/08/14/IMG_1.HEIC', '2026/08/20/IMG_NEW.MOV', 'albums/旅行/IMG_X.JPG'),
  )
  assert.equal(result.counts.cloudOnly, 2)
  const mov = result.groups.cloudOnly.find((i) => i.filename === 'IMG_NEW.MOV')
  assert.equal(mov?.kind, 'video')
  assert.equal(mov?.dirDate, '2026-08-20')
  // 展示路径保留云端真实大小写；path 仍是小写匹配键（两者不能混用，否则界面显示成小写）
  assert.equal(mov?.displayPath, '2026/08/20/IMG_NEW.MOV')
  assert.equal(mov?.path, '2026/08/20/img_new.mov')
  const album = result.groups.cloudOnly.find((i) => i.path === 'albums/旅行/img_x.jpg')
  assert.equal(album?.dirDate, null, '非 YYYY/MM/DD 目录不推断日期')
})

test('本地路径用正斜杠也能正确归一（历史库/测试数据的容错）', () => {
  const result = matchCloudDiff(
    [asset({ id: 11, path: 'icloud/2026/08/14/IMG_2.HEIC' })],
    cloud('2026/08/14/IMG_2.HEIC'),
  )
  assert.equal(result.counts.matched, 1)
})

test('同名的主图与配对视频不撞键：类型进键后应判一致', () => {
  // 现场样本：这两个实况的配对视频没带 _HEVC，直接沿用主图名，
  // 去扩展名后 PNG/JPG 与 MOV 撞同一个基名，云端也是两条 → 旧算法判「同名多份」
  const result = matchCloudDiff(
    [
      asset({
        id: 2658,
        path: 'icloud\\2025\\03\\29\\D6CE33C9.PNG',
        type: 'live',
        liveVideo: 'icloud\\2025\\03\\29\\D6CE33C9.MOV',
      }),
    ],
    cloud('2025/03/29/D6CE33C9.PNG', '2025/03/29/D6CE33C9.MOV'),
  )
  assert.equal(result.counts.matched, 1)
  assert.equal(result.counts.review, 0, '照片与视频各走各的键，不该被判成同名多份')
  assert.equal(result.counts.cloudOnly, 0)
})

test('两张同名照片仍然进待确认（类型进键没有放宽同名多份）', () => {
  const result = matchCloudDiff(
    [
      asset({ id: 21, path: 'icloud\\2026\\08\\14\\IMG_9.HEIC', size: 1000 }),
      asset({ id: 22, path: 'icloud\\2026\\08\\14\\IMG_9.HEIC', size: 1000 }),
    ],
    cloud('2026/08/14/IMG_9.HEIC', '2026/08/14/IMG_9.HEIC'),
  )
  assert.equal(result.counts.matched, 0, '两份内容完全相同，靠大小分不开，不能自动判一致')
  assert.equal(result.groups.review[0]?.reason, 'duplicate')
})

test('同名不同内容 + 数量相等 + 后缀等于自身字节数 → 一致，不打扰用户', () => {
  // 现场样本：iCloud 里两个都叫 IMG_0644.HEIC 的不同文件，
  // 下载后第二份被 icloudpd 改名为 IMG_0644-2233927.HEIC（2233927 就是它自己的字节数）
  const result = matchCloudDiff(
    [
      asset({ id: 31, path: 'icloud\\2025\\07\\05\\IMG_0644.HEIC', size: 1353554 }),
      asset({ id: 32, path: 'icloud\\2025\\07\\05\\IMG_0644-2233927.HEIC', size: 2233927 }),
    ],
    // 关键：云端清单里同名两条打印成完全相同的路径
    cloud('2025/07/05/IMG_0644.HEIC', '2025/07/05/IMG_0644.HEIC'),
  )
  assert.equal(result.counts.matched, 2)
  assert.equal(result.counts.review, 0)
  assert.equal(result.counts.cloudOnly, 0, '同路径的云端残留要按条数占用，不能漏一条')
  assert.equal(result.sizePaired, 2)
})

test('后缀与自身字节数不符 → 仍进待确认（不认来路不明的后缀）', () => {
  const result = matchCloudDiff(
    [
      asset({ id: 41, path: 'icloud\\2025\\07\\05\\IMG_0644.HEIC', size: 1353554 }),
      asset({ id: 42, path: 'icloud\\2025\\07\\05\\IMG_0644-9999999.HEIC', size: 2233927 }),
    ],
    cloud('2025/07/05/IMG_0644.HEIC', '2025/07/05/IMG_0644.HEIC'),
  )
  assert.equal(result.counts.matched, 0)
  assert.equal(result.groups.review[0]?.reason, 'duplicate')
  assert.equal(sizeSuffixOf('IMG_0644-9999999.HEIC'), 9999999)
})

test('云端只剩一份但本地恰好一份精确同名 → 认领它，剩余同键副本归本地独有', () => {
  const result = matchCloudDiff(
    [
      asset({ id: 51, path: 'icloud\\2025\\07\\05\\IMG_0644.HEIC', size: 1353554 }),
      asset({ id: 52, path: 'icloud\\2025\\07\\05\\IMG_0644-2233927.HEIC', size: 2233927 }),
    ],
    cloud('2025/07/05/IMG_0644.HEIC'),
  )
  assert.equal(result.counts.matched, 1, '精确同名那份认领云端唯一项')
  assert.equal(result.counts.review, 0, '不再是分不清的待确认')
  assert.equal(result.counts.localOnly, 1)
  assert.equal(result.groups.localOnly[0].id, 52)
  assert.equal(result.counts.cloudOnly, 0, '云端项已被认领，不能再漏进云端独有')
  assert.equal(result.groups.localOnly[0].duplicate?.cause, 'local-extra')
  assert.equal(result.groups.localOnly[0].duplicate?.matchedFilename, 'IMG_0644.HEIC')
})

test('iCloudPD EXIF 大小变化导致的重复下载 → 精确认领并带缺陷备注', () => {
  // 现场样本：cloud 1 份 b2fb...JPG；本地原名与 -1343058 副本均 1,342,926 bytes
  const name = 'b2fb06dfde87044a05e12294cb034f40.JPG'
  const result = matchCloudDiff(
    [
      asset({ id: 4034, path: `icloud\\2025\\03\\11\\${name}`, size: 1342926 }),
      asset({
        id: 4102,
        path: `icloud\\2025\\03\\11\\${name.replace('.JPG', '-1343058.JPG')}`,
        size: 1342926,
      }),
    ],
    cloud(`2025/03/11/${name}`),
  )
  assert.equal(result.counts.matched, 1)
  assert.equal(result.counts.localOnly, 1)
  assert.equal(result.counts.review, 0)
  assert.equal(result.counts.cloudOnly, 0)
  assert.equal(result.groups.localOnly[0].id, 4102)
  const dup = result.groups.localOnly[0].duplicate
  assert.equal(dup?.cause, 'icloudpd-exif-duplicate')
  assert.equal(dup?.matchedFilename, name)
  assert.match(dup?.summary ?? '', /iCloudPD.*重复下载/)
  assert.match(dup?.note ?? '', /1343058/)
  assert.match(dup?.note ?? '', /补写 JPEG EXIF/)
  assert.match(dup?.note ?? '', /不影响云端/)
})

test('非 JPEG 的普通同键多余副本即使同大小也不归因给 iCloudPD', () => {
  const result = matchCloudDiff(
    [
      asset({ id: 53, path: 'icloud\\2026\\01\\24\\IMG_1.HEIC', size: 5000 }),
      asset({ id: 54, path: 'icloud\\2026\\01\\24\\IMG_1-7624851.HEIC', size: 5000 }),
    ],
    cloud('2026/01/24/IMG_1.HEIC'),
  )
  assert.equal(result.counts.matched, 1)
  assert.equal(result.counts.localOnly, 1)
  assert.equal(result.groups.localOnly[0].duplicate?.cause, 'local-extra')
  assert.doesNotMatch(result.groups.localOnly[0].duplicate?.summary ?? '', /iCloudPD/)
})

test('云端同键 1 份但本地没有精确同名 → 仍待确认（不猜）', () => {
  const result = matchCloudDiff(
    [
      asset({ id: 55, path: 'icloud\\2025\\07\\05\\IMG_0644-1001.HEIC', size: 1000 }),
      asset({ id: 56, path: 'icloud\\2025\\07\\05\\IMG_0644-2001.HEIC', size: 2001 }),
    ],
    cloud('2025/07/05/IMG_0644.HEIC'),
  )
  assert.equal(result.counts.matched, 0)
  assert.equal(result.counts.localOnly, 0)
  assert.equal(result.counts.review, 2)
  assert.equal(result.groups.review[0]?.reason, 'duplicate')
  assert.equal(result.counts.cloudOnly, 0)
})

test('云端同键 1 份但本地精确同名命中多份 → 仍待确认（不猜）', () => {
  const result = matchCloudDiff(
    [
      asset({ id: 57, path: 'icloud\\2025\\07\\05\\IMG_0644.HEIC', size: 1000 }),
      asset({ id: 58, path: 'icloud\\2025\\07\\05\\IMG_0644.HEIC', size: 1000 }),
    ],
    cloud('2025/07/05/IMG_0644.HEIC'),
  )
  assert.equal(result.counts.matched, 0)
  assert.equal(result.counts.localOnly, 0)
  assert.equal(result.counts.review, 2)
  assert.equal(result.groups.review[0]?.reason, 'duplicate')
})

test('云端同路径两条、本地只有一份 → 待确认（缺一份，不猜）', () => {
  const result = matchCloudDiff(
    [asset({ id: 61, path: 'icloud\\2025\\01\\31\\IMG_9710.MOV', type: 'video', size: 103743388 })],
    cloud('2025/01/31/IMG_9710.MOV', '2025/01/31/IMG_9710.MOV'),
  )
  assert.equal(result.counts.review, 1)
  assert.equal(result.counts.cloudOnly, 0, '已归入待确认的云端项不得再列进云端独有')
  assert.equal(result.counts.localOnly, 0)
})

test('同名照片与同名视频各算各的：HEIC 不能拿云端的 MOV 顶替', () => {
  const result = matchCloudDiff(
    [asset({ id: 71, path: 'icloud\\2026\\08\\14\\IMG_5.HEIC' })],
    cloud('2026/08/20/IMG_5.MOV'),
  )
  assert.equal(result.counts.review, 0, 'HEIC 与 MOV 不是同一个文件，不该当成目录漂移')
  assert.equal(result.counts.localOnly, 1, '本地这张照片在云端确实没有了')
  assert.equal(result.counts.cloudOnly, 1)
})
