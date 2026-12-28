/**
 * 云端对齐检查：清单可信度判定（纯函数）
 *
 * 核心思想：**宁可多一次人工复核，也不能因为清单少了一半就把本地删一半**。
 * 这里所有条件都只影响「能不能执行清理」，报告本身照常展示 —— 用户仍然能看到差异，
 * 只是不能点「清理」。
 *
 * 单独成文件的原因：这是安全判定，必须能被单测直接覆盖；
 * 放进编排模块（index.ts）会把数据库、扫描器、icloudpd 一起拖进测试进程。
 */
import type { InventoryResult } from './inventory.js'
import type { DiffIntegrity } from './types.js'

export function evaluateIntegrity(input: { inventory: InventoryResult; localFiles: number }): DiffIntegrity {
  const { inventory, localFiles } = input
  const reasons: string[] = []

  if (inventory.timedOut) {
    reasons.push('读取云端清单超时（15 分钟），结果可能不完整')
  }
  if (inventory.exitCode !== 0) {
    const tail = inventory.stderr[inventory.stderr.length - 1]
    reasons.push(`icloudpd 异常退出（code=${inventory.exitCode ?? 'null'}）${tail ? `：${tail}` : ''}`)
  }
  if (inventory.stderr.some((line) => /has not finished indexing/i.test(line))) {
    reasons.push('iCloud 索引尚未就绪，云端清单可能不完整')
  }
  if (inventory.listingWarnings.length > 0) {
    reasons.push('icloudpd 报告云端数量与列表条数不一致（或列表提前结束），云端清单可能漏项')
  }
  if (inventory.files.length === 0) {
    reasons.push('云端清单为空（多半是认证或网络问题，而不是云端真的没有照片）')
  }
  // 输出格式变化：无法归一的行走多说明解析规则失效
  const unparsedRatio = inventory.stdoutLines > 0 ? inventory.unparsed.length / inventory.stdoutLines : 0
  if (inventory.unparsed.length > 20 && unparsedRatio > 0.005) {
    reasons.push(`有 ${inventory.unparsed.length} 行无法识别为清单项（输出格式可能已变化）`)
  }
  // 数量骤降：用户可能确实删了很多，但也可能是分页/接口异常 —— 交给人工确认
  if (localFiles > 100 && inventory.files.length < localFiles * 0.1) {
    reasons.push(`云端条目数（${inventory.files.length}）不足本地（${localFiles}）的 10%，数量异常`)
  }

  return { ok: reasons.length === 0, reasons }
}
