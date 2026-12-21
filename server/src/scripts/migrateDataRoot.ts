/**
 * 默认数据根迁移 CLI（旧布局 → <项目根>/data/{PhotoLib,cache}）
 *
 * 用法（先停后端）：
 *   cd server
 *   npm run build
 *   npm run migrate:data-root -- --dry-run   # 只预览，不改文件
 *   npm run migrate:data-root -- --yes       # 确认后执行迁移
 *
 * 为什么要先 build：与 start/scan/admin:reset 一样，正式命令运行 server/dist 下的编译产物；
 * 迁移脚本本身不含热逻辑，build 后运行能保证和当前后端版本一致。
 */
import {
  executeDefaultDataRootMigration,
  planDefaultDataRootMigration,
  type DataRootMigrationPlan,
} from '../core/dataRootMigration.js'
import { projectRoot } from '../core/projectRoot.js'

function printUsage(): void {
  console.error(
    [
      '用法：npm run migrate:data-root -- --dry-run | --yes',
      '  --dry-run  只检查并打印迁移计划，不修改任何文件',
      '  --yes      执行迁移（请先停止后端并确认已有备份）',
    ].join('\n'),
  )
}

function printPlan(plan: DataRootMigrationPlan): void {
  console.log('迁移计划：')
  console.log(`  旧照片库：${plan.oldPhotoLibDir}${plan.hasOldPhotoLib ? '' : '（不存在，跳过）'}`)
  console.log(`  旧缓存：  ${plan.oldCacheDir}`)
  console.log(`  新数据根：${plan.newDataRoot}`)
  console.log(`  新照片库：${plan.newPhotoLibDir}`)
  console.log(`  新缓存：  ${plan.newCacheDir}`)
  console.log(`  注册表库数量：${plan.rows.length}，未匹配旧前缀的路径数：${plan.untouchedPathCount}`)
  for (const row of plan.rows) {
    console.log(`  - 库 #${row.id}「${row.name}」`)
    console.log(
      `      library_root: ${row.libraryRoot.oldPath} → ${row.libraryRoot.newPath ?? '（保持不变）'}`,
    )
    console.log(`      cache_dir:    ${row.cacheDir.oldPath} → ${row.cacheDir.newPath ?? '（保持不变）'}`)
    console.log(`      cookie_dir:   ${row.cookieDir.oldPath} → ${row.cookieDir.newPath ?? '（保持不变）'}`)
  }
}

function main(): void {
  const dryRun = process.argv.includes('--dry-run')
  const yes = process.argv.includes('--yes')
  if (dryRun === yes) {
    printUsage()
    process.exit(2)
  }

  if (dryRun) {
    const plan = planDefaultDataRootMigration(projectRoot)
    printPlan(plan)
    console.log('\n仅为预览，未修改任何文件。确认无误后执行：npm run migrate:data-root -- --yes')
    return
  }

  const result = executeDefaultDataRootMigration(projectRoot)
  printPlan(result.plan)
  const fmt = (s: { files: number; bytes: number }) => `${s.files} 个文件 / ${s.bytes} 字节`
  console.log(`  迁移前缓存：${fmt(result.before.cache)}`)
  console.log(`  迁移后缓存：${fmt(result.after.cache)}`)
  if (result.before.photoLib && result.after.photoLib) {
    console.log(`  迁移前照片库：${fmt(result.before.photoLib)}`)
    console.log(`  迁移后照片库：${fmt(result.after.photoLib)}`)
  }
  console.log(`\n✓ 迁移完成。meta.db 备份：${result.backupMetaPath}`)
  console.log('请启动后验证照片墙与详情页，确认无误前不要删除 _bak 下的迁移备份。')
}

try {
  main()
} catch (err) {
  console.error(`\n✗ ${err instanceof Error ? err.message : String(err)}`)
  process.exit(1)
}
