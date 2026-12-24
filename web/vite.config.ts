import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'

/**
 * Vite 配置
 *
 * 关键点：开发服务器把 /api 开头的请求代理到后端 8899 端口，
 * 这样前端代码里写相对路径（/api/...）即可，无跨域问题。
 */
export default defineConfig({
  plugins: [vue()],
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8899',
        // 保留浏览器的 Host（默认 false）：后端做 Origin 同站校验时看到的站点
        // 与浏览器一致（如 localhost:5173），不要改写成 127.0.0.1:8899。
        changeOrigin: false,
        // 转发真实来源地址：不加这个，后端看到的对端永远是回环，
        // 局域网访问（--host）时「本机迁移」的来源判定会失效
        xfwd: true,
      },
    },
  },
})
