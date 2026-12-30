/**
 * MP4/MOV 容器解析模块的公共类型。
 *
 * 这个模块只依赖文件内容和 `node:fs`，不依赖扫描状态、数据库或上层业务类型，
 * 方便单独测试，也避免解析器反向依赖元数据业务层。
 */

/** `mvhd` 创建时间字段的明确状态：区分「写的是 0」和「字段缺失/错位」 */
export type CreationTimeKind = 'value' | 'zero' | 'missing' | 'invalid'

export interface Mp4Probe {
  contentIdentifier: string | null
  duration: number | null
  width: number | null
  height: number | null
  /** ISO8601（UTC），与 ffprobe 的 creation_time 同语义 */
  creationTime: string | null
  /** 创建时间字段状态：zero 表示文件明确写 0，不是解析残缺 */
  creationTimeKind: CreationTimeKind
  /** Apple QuickTime com.apple.quicktime.creationdate（通常带拍摄地时区偏移） */
  appleCreationDate: string | null
  /** 视频轨道旋转角，统一为 ffprobe displaymatrix 口径：0 / -90 / 90 / 180 */
  rotation: number
  /** nclx/nclc 的 transfer 特性（16=PQ、18=HLG 属 HDR）；未知时为 null */
  colorTransfer: number | null
  /**
   * 容器无法确定色彩传输特性：典型是 10-bit HEVC/AV1 但没写 `colr`，
   * 色彩信息只在码流 SPS 里。此时不能默认当 SDR，需调用方退 ffprobe。
   */
  colorUncertain: boolean
  /** 视频轨 sample entry 的 fourcc（如 hvc1 / avc1），辅助诊断；没有 stsd 时为 null */
  videoCodec: string | null
}

/** L1 校验后的结果，可直接当作 VideoMeta 使用（结构兼容） */
export interface Mp4VideoMeta {
  duration: number | null
  width: number | null
  height: number | null
  creationTime: string | null
  creationTimeKind: CreationTimeKind
  appleCreationDate: string | null
  contentIdentifier: string | null
  /** 是否为 HDR 传输特性；null = 色彩未知、不能判断（不应作为 SDR 断言） */
  hdr: boolean | null
}
