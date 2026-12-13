/**
 * 项目根（阶段 3-3 起成为唯一计算点）
 *
 * 为什么单独一个文件：`config.ts` 与 `core/libraryRuntime.ts` 都要用它，
 * 而两者互相不能 import（config 需要从 runtime 读投影路径，runtime 需要项目根来造默认值）。
 * 放进没有任何依赖的叶子模块，环就断了。
 *
 * 路径推导方式不变：本文件在 `<根>/server/src/core/`，向上三级即仓库根。
 * 刻意不写死盘符——工作区迁移过。
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))

/** 仓库根（`<根>/server/src/core` → `<根>`） */
export const projectRoot = path.resolve(here, '../../..')
