import { defineConfig } from 'vitepress'

export default defineConfig({
  title: 'iCloud 本地库 · 架构文档',
  description: '本地 iCloud 照片浏览器的架构说明（唯一事实源）',
  lang: 'zh-CN',
  cleanUrls: true,
  themeConfig: {
    nav: [
      { text: '架构总览', link: '/' },
      { text: '后端与数据', link: '/01-后端与数据' },
      { text: '媒体处理', link: '/02-媒体处理' },
      { text: '同步与多云', link: '/03-同步与多云' },
      { text: '前端', link: '/04-前端' },
    ],
    sidebar: [
      {
        text: '架构文档',
        items: [
          { text: '00 总览', link: '/' },
          { text: '01 后端与数据', link: '/01-后端与数据' },
          { text: '02 媒体处理', link: '/02-媒体处理' },
          { text: '03 同步与多云', link: '/03-同步与多云' },
          { text: '04 前端', link: '/04-前端' },
        ],
      },
    ],
    outline: {
      level: [2, 3],
      label: '本页目录',
    },
    docFooter: {
      prev: '上一篇',
      next: '下一篇',
    },
    search: {
      provider: 'local',
    },
    lastUpdated: false,
  },
})