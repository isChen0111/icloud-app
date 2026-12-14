/**
 * 路由（hash 模式）
 *
 * 对齐 iCloud 的 hash 深链设计（#/i,pz,GUID,index/）：
 * - hash 模式在本地/静态部署下无需服务器配置，天然支持刷新保留位置
 * - /photo/:id 详情路由：可直接分享/收藏一条"第 N 张照片"的链接
 */
import { createRouter, createWebHashHistory } from 'vue-router'

const router = createRouter({
  history: createWebHashHistory(),
  routes: [
    { path: '/', name: 'grid', component: () => import('../views/GridView.vue') },
    { path: '/photo/:id', name: 'detail', component: () => import('../views/DetailView.vue') },
    // 管理台曾经是 `/admin` 一个独立路由（已随 S4 删除，2026-12-14）：
    // 它并进设置中心的「用户与照片库」标签页。留一个 302 到设置页没有意义——
    // 路由组件无法「打开设置页」这个状态，redirect 过去只会落到照片墙。
    // 老书签 `#/admin` 会落到下面的 catch-all，回照片墙，这与「页面已经不在」一致。
    { path: '/:pathMatch(.*)*', redirect: '/' },
  ],
})

export default router
