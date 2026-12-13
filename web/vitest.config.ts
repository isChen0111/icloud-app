import { defineConfig } from 'vitest/config'
import vue from '@vitejs/plugin-vue'

/**
 * vitest 配置（阶段 5-1 起步）
 *
 * 与 `vite.config.ts` 分开：那边是 dev server 与构建，这边只管测试，
 * 免得为了加一个 test 字段去动代理配置（改坏了只有人工点页面才能发现）。
 *
 * jsdom 而不是 node：`useCountdown` 用的是 `window.setInterval`，
 * 后面要测的 store / 组件也都摸 DOM。
 */
export default defineConfig({
  plugins: [vue()],
  test: {
    environment: 'jsdom',
    include: ['src/**/*.test.ts'],
  },
})
