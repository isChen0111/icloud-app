/**
 * QuickTime / ISO `meta` 元数据解析（keys + ilst）。
 *
 * 关键点：
 * 1. 一个 moov 里可能有多个 `meta`：新版 iPhone 会先在视频 trak 内写轨道级 meta
 *    （镜头、机型等），真正的容器级 `moov/meta` 在更后面，不能只取第一个。
 * 2. 每个 `meta` 里的 `keys` 表只对**同一个 meta 内**的 `ilst` 生效，不能跨 meta 共享，
 *    也不能用后一个 meta 的 keys 去解释前一个 meta 的 ilst（FFmpeg 2026 修复过同类问题）。
 * 3. iPhone QuickTime `meta` 可能省略 FullBox 的 version/flags 4 字节，也有标准写法；
 *    只对 meta 内容起点做这两种候选判断，其余 box 严格按 size 遍历。
 * 4. 容器级 meta 优先级高于轨道级 meta；容器级缺失的 key 才看轨道级。
 */
import { collectChildBoxes, findBySignature, readBox, type Box } from './box.js'

const CONTENT_IDENTIFIER_KEY = 'com.apple.quicktime.content.identifier'
const APPLE_CREATION_DATE_KEY = 'com.apple.quicktime.creationdate'

interface MetaStringValues {
  [key: string]: string | undefined
}

function looksLikeMetaChildren(buf: Buffer, start: number, end: number): boolean {
  if (start + 8 > end) return false
  const { boxes, complete } = collectChildBoxes(buf, start, end)
  if (!boxes.length) return false
  const known = new Set(['hdlr', 'keys', 'ilst', 'free', 'skip', 'uuid'])
  const hasKnown = boxes.some((b) => b.type === 'keys' || b.type === 'ilst' || b.type === 'hdlr')
  if (!hasKnown) return false
  // 完整解析时，所有顶层子 box 都应是 meta 常见子类型（忽略未知扩展时只在末尾不完整兜底）
  return complete || boxes.every((b) => known.has(b.type))
}

/** 兼容带 FullBox version/flags 与省略它的 QuickTime meta，返回内容子 box 的起点 */
function metaChildrenStart(buf: Buffer, meta: Box): number | null {
  if (meta.bodyStart + 8 > meta.end) return null
  for (const start of [meta.bodyStart + 4, meta.bodyStart]) {
    if (looksLikeMetaChildren(buf, start, meta.end)) return start
  }
  return null
}

function parseKeys(buf: Buffer, box: Box): string[] {
  // 常见写法 FullBox(4) + count(4)；也兼容省略 version/flags 的 QuickTime 写法
  for (const skip of [4, 0]) {
    const base = box.bodyStart + skip
    if (base + 4 > box.end) continue
    const count = buf.readUInt32BE(base)
    if (count === 0 || base + 4 + count * 8 > box.end) continue
    const keys: string[] = []
    let offset = base + 4
    let ok = true
    for (let i = 0; i < count; i++) {
      if (offset + 8 > box.end) {
        ok = false
        break
      }
      const size = buf.readUInt32BE(offset)
      if (size < 8 || offset + size > box.end) {
        ok = false
        break
      }
      keys.push(buf.toString('utf8', offset + 8, offset + size).replace(/\0+$/, ''))
      offset += size
    }
    if (ok) return keys
  }
  return []
}

function decodeUtf16Be(payload: Buffer): string {
  if (payload.length >= 2 && payload[0] === 0xff && payload[1] === 0xfe) {
    return payload.subarray(2).toString('utf16le')
  }
  const bytes = payload
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return Buffer.from(bytes.subarray(2)).swap16().toString('utf16le')
  }
  const swapped = Buffer.from(bytes)
  if (swapped.length % 2 === 0) swapped.swap16()
  return swapped.toString('utf16le')
}

function parseDataValue(buf: Buffer, data: Box): string | null {
  // data: type_indicator(4) + locale_indicator(4) + payload
  if (data.bodyStart + 8 > data.end) return null
  const type = buf.readUInt32BE(data.bodyStart)
  const payload = buf.subarray(data.bodyStart + 8, data.end)
  switch (type) {
    case 1:
      return payload.toString('utf8').replace(/\0+$/, '').trim() || null
    case 2:
      return decodeUtf16Be(payload).replace(/\0+$/, '').trim() || null
    default:
      // 色彩/整数等 data 类型不是字符串元数据；这里只需要文本 key
      return null
  }
}

/** 解析单个 meta 的 keys + ilst，返回 key 名 → 文本值；key 索引严格在本 meta 内解析 */
function parseMetaStrings(buf: Buffer, meta: Box): MetaStringValues {
  const childrenStart = metaChildrenStart(buf, meta)
  if (childrenStart == null) return {}
  const { boxes } = collectChildBoxes(buf, childrenStart, meta.end)
  let keys: string[] = []
  let ilst: Box | null = null
  for (const child of boxes) {
    if (child.type === 'keys') keys = parseKeys(buf, child)
    else if (child.type === 'ilst') ilst = child
  }
  if (!keys.length || !ilst) return {}
  const values: MetaStringValues = {}
  for (const item of childBoxesLoose(buf, ilst.bodyStart, ilst.end)) {
    if (item.start + 8 > item.end) continue
    // ilst 子项类型就是 1-based key index 的 4 字节整数
    const keyIndex = buf.readUInt32BE(item.start + 4)
    const key = keys[keyIndex - 1]
    if (!key) continue
    let value: string | null = null
    for (const data of childBoxesLoose(buf, item.bodyStart, item.end)) {
      if (data.type !== 'data') continue
      value = parseDataValue(buf, data)
      if (value) break
    }
    if (value && (values[key] == null || values[key] === '')) values[key] = value
  }
  return values
}

/** 解析 ilst 内部时容忍个别坏子项，但不越界；正常文件与严格 walk 等价 */
function childBoxesLoose(buf: Buffer, start: number, end: number): Box[] {
  const boxes: Box[] = []
  let offset = start
  while (offset + 8 <= end) {
    const box = readBox(buf, offset, end)
    if (!box) break
    boxes.push(box)
    if (box.end <= offset) break
    offset = box.end
  }
  return boxes
}

function containsBox(list: Box[], box: Box): boolean {
  return list.some((b) => b.start === box.start && b.end === box.end)
}

function findMetaBySignature(buf: Buffer, moov: Box): Box[] {
  const found: Box[] = []
  let searchFrom = moov.bodyStart
  const sig = Buffer.from('meta', 'latin1')
  for (let guard = 0; guard < 1000; guard++) {
    const idx = buf.indexOf(sig, searchFrom)
    if (idx === -1 || idx + 4 > moov.end) break
    const start = idx - 4
    if (start >= moov.bodyStart) {
      const size = buf.readUInt32BE(start)
      if (size >= 8 && start + size <= moov.end) {
        const box: Box = { type: 'meta', start, bodyStart: idx + 4, end: start + size }
        if (!containsBox(found, box)) found.push(box)
      }
    }
    searchFrom = idx + 4
  }
  return found
}

/**
 * 收集 moov 下的所有 meta box，顺序为：容器级（moov/meta、moov/udta/meta）在前，
 * 轨道级（various trak/meta、trak/udta/meta）在后。
 * 若严格遍历中途不完整（某些写出器 size 字段不规范），在 moov 范围用签名查找补齐。
 */
export function collectMetaBoxes(buf: Buffer, moov: Box): Box[] {
  const container: Box[] = []
  const tracks: Box[] = []
  let intact = true

  const collectOwnAndUdta = (parent: Box, target: Box[]): void => {
    const result = collectChildBoxes(buf, parent.bodyStart, parent.end)
    if (!result.complete) intact = false
    for (const child of result.boxes) {
      if (child.type === 'meta') target.push(child)
      else if (child.type === 'udta') {
        const udta = collectChildBoxes(buf, child.bodyStart, child.end)
        if (!udta.complete) intact = false
        for (const u of udta.boxes) {
          if (u.type === 'meta') target.push(u)
        }
      }
    }
  }

  const moovChildren = collectChildBoxes(buf, moov.bodyStart, moov.end)
  if (!moovChildren.complete) intact = false
  const trakRanges: Box[] = []
  for (const child of moovChildren.boxes) {
    if (child.type === 'meta') container.push(child)
    else if (child.type === 'udta') {
      const udta = collectChildBoxes(buf, child.bodyStart, child.end)
      if (!udta.complete) intact = false
      for (const u of udta.boxes) if (u.type === 'meta') container.push(u)
    } else if (child.type === 'trak') {
      trakRanges.push(child)
      collectOwnAndUdta(child, tracks)
    }
  }

  if (!intact || (container.length === 0 && tracks.length === 0)) {
    // 兜底补到的 meta 仍按「是否位于任意 trak 范围内」分类，保证容器级优先不倒退
    for (const b of findMetaBySignature(buf, moov)) {
      const inTrak = trakRanges.some((t) => b.start >= t.start && b.end <= t.end)
      const target = inTrak ? tracks : container
      if (!containsBox(target, b)) target.push(b)
    }
  }

  const all: Box[] = []
  for (const b of [...container, ...tracks]) {
    if (!containsBox(all, b)) all.push(b)
  }
  return all
}

export interface MovieMetadata {
  contentIdentifier: string | null
  appleCreationDate: string | null
}

/** 跨全部 meta 取容器级优先的 CID 与 Apple 拍摄日期；每个 meta 独立 keys/ilst */
export function parseMovieMetadata(buf: Buffer, moov: Box): MovieMetadata {
  let contentIdentifier: string | null = null
  let appleCreationDate: string | null = null
  for (const meta of collectMetaBoxes(buf, moov)) {
    const values = parseMetaStrings(buf, meta)
    if (!contentIdentifier) {
      const v = values[CONTENT_IDENTIFIER_KEY]?.trim()
      if (v) contentIdentifier = v
    }
    if (!appleCreationDate) {
      const v = values[APPLE_CREATION_DATE_KEY]?.trim()
      if (v) appleCreationDate = v
    }
  }
  return { contentIdentifier, appleCreationDate }
}
