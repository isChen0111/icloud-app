/**
 * 照片墙分页游标：base64url("<taken_at_utc>|<id>")
 *
 * 为什么不用 offset：翻页期间新增/删除照片会让 offset 错位，同一张会被看到两次
 * 或者被跳过；游标锚在「最后一条的位置」上，天然不受插入影响。
 */
/** 编码分页游标 */
export function encodeCursor(dateTaken: string, id: number): string {
  return Buffer.from(`${dateTaken}|${id}`).toString('base64url')
}

/**
 * 解码分页游标；失败返回 null（视为首页）
 */
export function decodeCursor(cursor: string | undefined): { dateTaken: string; id: number } | null {
  if (!cursor) return null
  try {
    const [dateTaken, id] = Buffer.from(cursor, 'base64url').toString('utf8').split('|')
    if (!dateTaken || !id) return null
    const idNum = Number(id)
    if (!Number.isInteger(idNum) || idNum <= 0) return null
    return { dateTaken, id: idNum }
  } catch {
    return null
  }
}
