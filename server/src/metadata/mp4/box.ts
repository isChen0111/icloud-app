/**
 * ISO BMFF（MP4/MOV）box 基础读取。
 *
 * 原则：先按真实 box 树严格遍历（size 字段必须合法、不能越界、不能死循环）；
 * 只有已知会写出不规范内容的局部（如 QuickTime `meta` 省略 version/flags）才做
 * 受控的多候选尝试，不在整段 buffer 上盲搜第一个同名签名。
 */

export interface Box {
  type: string
  /** box 起点（含 size 字段） */
  start: number
  /** 内容起点（跳过 size + type + 可能的 64 位长度） */
  bodyStart: number
  end: number
}

/** 读一个 box 头；结构不合法返回 null（数据错位时立即停止，不猜） */
export function readBox(buf: Buffer, offset: number, limit: number): Box | null {
  if (offset < 0 || offset + 8 > limit || limit > buf.length) return null
  let size = buf.readUInt32BE(offset)
  const type = buf.toString('latin1', offset + 4, offset + 8)
  let headerSize = 8
  if (size === 1) {
    // 64 位长度：size=1 时后 8 字节才是真实大小（超大 MOV 才会用到）
    if (offset + 16 > limit) return null
    const big = buf.readBigUInt64BE(offset + 8)
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) return null
    size = Number(big)
    headerSize = 16
  } else if (size === 0) {
    // size=0 表示「一直到文件（当前容器）结尾」
    size = limit - offset
  }
  if (size < headerSize || size > limit - offset) return null
  return { type, start: offset, bodyStart: offset + headerSize, end: offset + size }
}

/** 按顺序遍历同级 box；遇到结构错误或 size=0 死循环即停止 */
export function* walk(buf: Buffer, start: number, end: number): Generator<Box> {
  let offset = start
  while (offset + 8 <= end) {
    const box = readBox(buf, offset, end)
    if (!box) return
    yield box
    if (box.end <= offset) return
    offset = box.end
  }
}

/**
 * 收集同级 box，并告知是否完整走到末尾。
 * 末尾剩余不足 8 字节且全是 0 视为合法对齐填充；其余截断/错位返回 complete=false。
 */
export function collectChildBoxes(
  buf: Buffer,
  start: number,
  end: number,
): { boxes: Box[]; complete: boolean } {
  const boxes: Box[] = []
  let offset = start
  while (offset + 8 <= end) {
    const box = readBox(buf, offset, end)
    if (!box) return { boxes, complete: false }
    boxes.push(box)
    if (box.end <= offset) return { boxes, complete: false }
    offset = box.end
  }
  let complete = true
  for (let i = offset; i < end; i++) {
    if (buf[i] !== 0) {
      complete = false
      break
    }
  }
  return { boxes, complete }
}

/**
 * 在 [start, end) 内找指定类型的 box，可递归进容器。
 * 深度限制 4 层：moov → trak → mdia → minf 足够覆盖 tkhd/mvhd/udta/meta 的位置。
 */
export function findBox(buf: Buffer, start: number, end: number, type: string, depth = 4): Box | null {
  for (const box of walk(buf, start, end)) {
    if (box.type === type) return box
  }
  if (depth === 0) return null
  const containers = ['moov', 'trak', 'mdia', 'minf', 'udta', 'stbl', 'edts', 'dinf']
  for (const box of walk(buf, start, end)) {
    if (!containers.includes(box.type)) continue
    const found = findBox(buf, box.bodyStart, box.end, type, depth - 1)
    if (found) return found
  }
  return null
}

/**
 * 按 4 字节类型签名找 box，**不依赖沿途 box size**。
 *
 * 只在受控范围作容错兜底：例如 QuickTime `meta` 的内容起点有两种写法，
 * 或真实 box 树遍历中途遇到坏长度时，在 moov 范围内补找 meta。
 * 使用时必须同时校验 box size 边界，调用方还要验证解析出的结构，不能盲信。
 */
export function findBySignature(
  buf: Buffer,
  from: number,
  to: number,
  type: string,
  occurrence = 0,
): Box | null {
  const sig = Buffer.from(type, 'latin1')
  let idx = buf.indexOf(sig, from)
  let found = 0
  while (idx !== -1 && idx + 4 <= to) {
    const start = idx - 4
    if (start >= from) {
      const size = buf.readUInt32BE(start)
      if (size >= 8 && start + size <= to) {
        if (found === occurrence) return { type, start, bodyStart: idx + 4, end: start + size }
        found++
      }
    }
    idx = buf.indexOf(sig, idx + 1)
  }
  return null
}
