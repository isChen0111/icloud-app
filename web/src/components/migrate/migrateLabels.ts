import type { MigrateVerdict } from '../../types'

/** 预检结论的用户可读名称（候选列表徽标、待迁移问题明细共用） */
export function verdictLabel(kind: MigrateVerdict): string {
  switch (kind) {
    case 'ok':
      return '可迁移'
    case 'cloud-missing':
      return '云端未找到'
    case 'cloud-ambiguous':
      return '云端有多份'
    case 'target-exists-same':
      return '目标已存在'
    case 'target-exists-diff':
      return '目标同名不同内容'
    case 'local-changed':
      return '本地已变动'
    default:
      return '需处理'
  }
}

export function dateOf(iso: string): string {
  return iso.slice(0, 10)
}
