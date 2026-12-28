/**
 * 媒体类型判定（阶段 2-5）
 *
 * 抽出的原因：同一份扩展名白名单在 `scanner/index.ts` 与 `import/fsImport.ts` 各写了一遍。
 * 两份表一旦分叉，后果是「导入时算照片、扫描时不算」——文件躺在库里却进不了照片墙，
 * 而两边的测试都各自绿着，谁也不知道。
 *
 * 类型只有两种而不是三种：`live`（实况）不是按扩展名判出来的（HEIC + 同名 MOV 配对，
 * 见 media/livePair.ts），这里只回答「这张文件到底算图还是算视频」。
 */

/** 图片扩展名（小写，含点） */
export const IMAGE_EXTS: ReadonlySet<string> = new Set([
  '.heic',
  '.heif',
  '.jpg',
  '.jpeg',
  '.png',
  '.gif',
  '.tiff',
])

/** 视频扩展名（小写，含点） */
export const VIDEO_EXTS: ReadonlySet<string> = new Set(['.mov', '.mp4', '.m4v', '.avi'])

export type MediaKind = 'image' | 'video'

/**
 * 由文件名判类型；非媒体文件返回 null。
 *
 * 兼容传入「没有扩展名的裸名字」（如 `.heic` 这种隐藏文件被 readdir 读成 name='.heic'）：
 * 这时 `path.extname('.heic')` 返回空串，调用方原本就是在做这个兜底，
 * 统一收进这里，避免每个调用点各写一次。
 */
export function mediaKindOf(fileName: string): MediaKind | null {
  const lower = fileName.toLowerCase()
  const ext = lower.includes('.') ? lower.slice(lower.lastIndexOf('.')) : lower
  if (IMAGE_EXTS.has(ext)) return 'image'
  if (VIDEO_EXTS.has(ext)) return 'video'
  return null
}

/** 是否 HEIC/HEIF（缩略图需要额外解码器，判断散在多处） */
export function isHeicName(fileName: string): boolean {
  const lower = fileName.toLowerCase()
  return lower.endsWith('.heic') || lower.endsWith('.heif')
}
