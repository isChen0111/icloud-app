import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isListingIncompleteLine } from './listingCheck.js'

test('isListingIncompleteLine：识别 1.37.0 列表数量不一致 WARNING', () => {
  assert.equal(
    isListingIncompleteLine(
      "2026-12-28 01:00:00 WARNING  iCloud counts 3 items in the library but listed 1. Asking again where the listing ended and at the last counted position returned nothing new, so the run goes on as complete, but the counts still don't match",
    ),
    true,
  )
  assert.equal(
    isListingIncompleteLine(
      "iCloud counts 512 items in album Recently Deleted but listed 509; the counts still don't match",
    ),
    true,
  )
})

test('isListingIncompleteLine：识别旧的列表提前结束错误行', () => {
  assert.equal(
    isListingIncompleteLine(
      'ERROR  iCloud listed only 178 of 185 items in album Recently Deleted; the listing ended early, so not everything was downloaded. Run icloudpd again to download the rest',
    ),
    true,
  )
})

test('isListingIncompleteLine：普通下载/信息日志不误判', () => {
  assert.equal(isListingIncompleteLine('INFO  All photos and videos have been downloaded'), false)
  assert.equal(isListingIncompleteLine('INFO  Downloading 3 original photos and videos'), false)
  assert.equal(isListingIncompleteLine('DEBUG  Response for IMG_0001.HEIC: status 200'), false)
})
