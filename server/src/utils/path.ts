import path from 'node:path'

/**
 * 资产来源（对应 assets.source 列）。
 *
 * 只有两个合法值：`icloud` = icloudpd 下载，`import` = 用户导入。
 * 云端口径对齐检查只会碰 icloud 这一侧。
 */
export type AssetSource = 'icloud' | 'import'

/**
 * 从库内相对路径判断来源子树。
 *
 * 为什么不在 SQL 里现算 `substr(file_path,1,6)`：照片墙的「来源筛选」要按
 * `(source, date_taken DESC, id DESC)` 走索引，表达式列用不上索引。扫描入库时
 * 落成实体列，查询只做等值比较。
 *
 * 判定容错：`import` / `import\...` / `import/...` 都算导入；
 * 其余一律算 icloud —— 旧版本的库曾把文件直接放在库根（没有 `icloud/` 前缀），
 * 那些文件本质也是 iCloud 下载，不能因为拿不到前缀就被筛成「两边都不是」。
 */
export function sourceOfRelPath(relPath: string): AssetSource {
  const normalized = relPath.replace(/\\/g, '/')
  return normalized === 'import' || normalized.startsWith('import/') ? 'import' : 'icloud'
}

/**
 * 解析「来源」筛选参数（照片墙 / 搜索 / 月份分组共用同一口径）。
 *
 * 缺省、空串、`all` 都等于「全部」；只有 icloud / import 两个合法值。
 * 其余值一律报错，不静默回退——静默回退会让「筛选没生效」看起来像「筛选没有数据」。
 */
export function parseSourceParam(raw: string | undefined): { source?: AssetSource; error?: string } {
  if (raw === undefined || raw === '' || raw === 'all') return {}
  if (raw === 'icloud' || raw === 'import') return { source: raw }
  return { error: "source must be 'icloud', 'import' or 'all'" }
}

/**
 * 资产类型（对应 assets.type 列）。
 *
 * `live` 是一个**资产**而不是两个文件：实况照片在照片墙上显示主图并带 LIVE 角标，
 * 它的配对视频是 `live_video` 字段，不单独成为一行。所以「实况 / 视频 / 图片」
 * 三选一与库里 `type` 的三个取值一一对应，不存在「实况也算视频」的重叠。
 */
export type AssetType = 'photo' | 'video' | 'live'

/**
 * 解析「类型」筛选参数（照片墙 / 搜索 / 月份分组共用同一口径）。
 *
 * 与来源筛选一样：缺省、空串、`all` 都等于「全部」，非法值报错不静默回退。
 * 两个筛选维度是 **AND 关系**（比如「iCloud + 实况」= 云端的实况照片），
 * 各自独立解析、各自可选，互不牵连。
 */
export function parseTypeParam(raw: string | undefined): { type?: AssetType; error?: string } {
  if (raw === undefined || raw === '' || raw === 'all') return {}
  if (raw === 'photo' || raw === 'video' || raw === 'live') return { type: raw }
  return { error: "type must be 'photo', 'video', 'live' or 'all'" }
}

/**
 * 安全解析「库内相对路径」为绝对路径（审查 P2-6）。
 *
 * file_path 由扫描/导入写入，约定是相对 library_root、不含 ..；但读路径此前直接
 * `path.join(config.libraryRoot, file_path)`，一旦 DB 被篡改或写入方出 bug
 * （含 `..` 或绝对路径），就会越界读库外文件。
 * 拼接后必须仍落在 root 内，越界返回 null，调用方按「文件缺失 / 资产异常」处理。
 */
export function resolveInsideRoot(root: string, rel: string): string | null {
  if (path.isAbsolute(rel)) return null
  const abs = path.resolve(root, rel)
  const relCheck = path.relative(root, abs)
  // relCheck 为空串（= root 本身，目录不是文件）或越出 root（.. 开头 / 绝对路径）都拒绝
  if (relCheck === '' || relCheck.startsWith('..') || path.isAbsolute(relCheck)) return null
  return abs
}
