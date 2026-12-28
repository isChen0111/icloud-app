/**
 * icloudpd 列表不完整告警识别。
 *
 * icloudpd 1.37.0 起，对部分账号（iCloud 在列表末尾重复返回首项）的列表数量不一致，
 * 不再以「the listing ended early」非零退出，而是打印 WARNING 并退出 0：
 *   iCloud counts N items in the library but listed M. Asking again where the listing
 *   ended and at the last counted position returned nothing new, so the run goes on as
 *   complete, but the counts still don't match
 *
 * 这条告警说明云端给出的总数和实际列出的条目数不一致，存在漏项可能；调用方必须把它
 * 当作「清单不完整」处理，不能在退出码 0 时直接判成功。
 */
const LISTING_INCOMPLETE_PATTERNS: RegExp[] = [
  /iCloud counts \d+ items? in .+? but listed \d+/i,
  /counts still don[’']t match/i,
  /iCloud listed only \d+ of \d+ items? in .+?;\s*the listing ended early/i,
]

export function isListingIncompleteLine(line: string): boolean {
  return LISTING_INCOMPLETE_PATTERNS.some((re) => re.test(line))
}
