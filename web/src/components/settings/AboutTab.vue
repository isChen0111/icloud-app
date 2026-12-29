<script setup lang="ts">
/**
 * 设置中心 · 关于页（设计稿 ④ 第四个导航页）
 *
 * 纯静态：不读后端、不持状态，唯一的外部输入是 package.json 里的版本号。
 * 从 SettingsView 拆出的理由是「它和其余三页没有任何共享状态」——
 * 留在主文件里只会让那 2500 行更难读（模板 112 行 + 样式 80 行）。
 *
 * 排版约定：身份卡（应用名 + 版本徽章 + 一句话定位）→ 蓝色竖线引言 →
 * 「功能」两列网格 → 「数据与隐私」图标清单 → 底部技术栈。
 * 标签承载概览、图标清单承载承诺，避免大段纯文字。
 */
import { version as appVersion } from '../../../package.json'
</script>

<template>
  <!-- 关于页：身份卡式排版。标签承载功能概览，图标清单承载安全承诺，避免大段纯文字 -->
  <div class="about-hero">
    <div class="about-app">
      <span class="about-app-name">iCloud 本地库</span>
      <span class="about-ver">v{{ appVersion }}</span>
    </div>
    <div class="about-tagline">把 iCloud 装不下的照片和视频搬回本机，还能照常翻看</div>
  </div>

  <p class="about-intro">
    iCloud
    同步先把云端照片在本机留一份，也是补下缺失项的入口；对齐检查用云端清单核对本地，列出差异并清理云端已删的本地残留；云端空间释放把占空间的大件搬进本地导入目录，腾出云端配额。三件事合起来是一个库，在照片墙上照常翻看。
  </p>

  <div class="about-label">功能</div>
  <div class="about-feats">
    <div class="feat">
      <svg class="feat-ico" viewBox="0 0 16 16" aria-hidden="true">
        <rect x="2" y="2" width="5" height="5" rx="1" />
        <rect x="9" y="2" width="5" height="5" rx="1" />
        <rect x="2" y="9" width="5" height="5" rx="1" />
        <rect x="9" y="9" width="5" height="5" rx="1" />
      </svg>
      <div class="feat-body">
        <div class="feat-t">照片墙</div>
        <div class="feat-d">虚拟滚动覆盖全库，几万张也能流畅翻</div>
      </div>
    </div>
    <div class="feat">
      <svg class="feat-ico" viewBox="0 0 16 16" aria-hidden="true">
        <rect x="2" y="3" width="12" height="11" rx="2" />
        <path d="M2 6.5h12M5.5 1.5v3M10.5 1.5v3" />
      </svg>
      <div class="feat-body">
        <div class="feat-t">月份分组</div>
        <div class="feat-d">按拍摄时间归组，点年月直达任意一天</div>
      </div>
    </div>
    <div class="feat">
      <svg class="feat-ico" viewBox="0 0 16 16" aria-hidden="true">
        <circle cx="8" cy="8" r="6.5" />
        <path d="M6.5 5.5v5l4-2.5-4-2.5Z" />
      </svg>
      <div class="feat-body">
        <div class="feat-t">实况照片</div>
        <div class="feat-d">按住即播，带原声，松开即停</div>
      </div>
    </div>
    <div class="feat">
      <svg class="feat-ico" viewBox="0 0 16 16" aria-hidden="true">
        <rect x="1.5" y="3" width="13" height="10" rx="2" />
        <path d="M6.5 6v4l3.5-2-3.5-2Z" />
      </svg>
      <div class="feat-body">
        <div class="feat-t">视频播放</div>
        <div class="feat-d">流式播放不等待，进度随意拖</div>
      </div>
    </div>
    <div class="feat">
      <svg class="feat-ico" viewBox="0 0 16 16" aria-hidden="true">
        <circle cx="7" cy="7" r="4.5" />
        <path d="m10.5 10.5 3 3" />
      </svg>
      <div class="feat-body">
        <div class="feat-t">全文检索</div>
        <div class="feat-d">文件名与日期都能搜，3 字符片段即可命中</div>
      </div>
    </div>
    <div class="feat">
      <svg class="feat-ico" viewBox="0 0 16 16" aria-hidden="true">
        <path d="M4.5 11.5h6.8a2.4 2.4 0 0 0 .5-4.75 3.4 3.4 0 0 0-6.6-.85A2.6 2.6 0 0 0 4.5 11.5Z" />
        <path d="M8 6.8v4M6.5 9.3 8 10.8l1.5-1.5" />
      </svg>
      <div class="feat-body">
        <div class="feat-t">iCloud 同步</div>
        <div class="feat-d">icloudpd 增量拉取，登录凭据保存在本地</div>
      </div>
    </div>
    <div class="feat">
      <svg class="feat-ico" viewBox="0 0 16 16" aria-hidden="true">
        <rect x="5" y="5" width="9" height="9" rx="2" />
        <path d="M11 5V4a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v5a2 2 0 0 0 2 2h1" />
      </svg>
      <div class="feat-body">
        <div class="feat-t">多照片库</div>
        <div class="feat-d">各库独立目录、连接与任务，切库不打断；本地账号与权限隔离</div>
      </div>
    </div>
    <div class="feat">
      <svg class="feat-ico" viewBox="0 0 16 16" aria-hidden="true">
        <path d="M1.5 4.5v8a1 1 0 0 0 1 1h11a1 1 0 0 0 1-1v-6a1 1 0 0 0-1-1H8L6.5 3.5h-4a1 1 0 0 0-1 1Z" />
        <path d="M8 11V8M6.2 9.3 8 7.5l1.8 1.8" />
      </svg>
      <div class="feat-body">
        <div class="feat-t">本地导入</div>
        <div class="feat-d">自动按日期归置、补拍摄时间、配对实况</div>
      </div>
    </div>
    <!-- 2026-12 新增：云端对齐检查与云端空间释放。接在「怎么把照片弄进来」之后，
         形成「进来之后怎么核对、怎么腾空间」的收尾，再往下是性能亮点 -->
    <div class="feat">
      <svg class="feat-ico" viewBox="0 0 16 16" aria-hidden="true">
        <rect x="2" y="2.5" width="12" height="11" rx="2" />
        <path d="M4.5 5.8h4M4.5 8.2h2.2M8.3 10.4l1.5 1.5 2.7-2.9" />
      </svg>
      <div class="feat-body">
        <div class="feat-t">云端对齐检查</div>
        <div class="feat-d">用云端清单核对本地，标出差异并清理云端已删残留；补下载走同步</div>
      </div>
    </div>
    <div class="feat">
      <svg class="feat-ico" viewBox="0 0 16 16" aria-hidden="true">
        <path d="M1.5 2.5h13v3.2h-13z" />
        <path d="M2.5 5.7h11v7.8h-11z" />
        <path d="M8 7.6v3.4M6.3 9.4 8 11.1l1.7-1.7" />
      </svg>
      <div class="feat-body">
        <div class="feat-t">云端空间释放</div>
        <div class="feat-d">按容量把云端视频搬回本机，校验通过后再删云端原片</div>
      </div>
    </div>
    <!-- 性能亮点成对放一行：自动扫描与监听 + 硬件自适应调度 -->
    <div class="feat">
      <svg class="feat-ico" viewBox="0 0 16 16" aria-hidden="true">
        <path d="M2.5 4.5a6 6 0 0 1 10.5-1.8" />
        <path d="M13.5 2.5v3h-3" />
        <path d="M13.5 11.5a6 6 0 0 1-10.5 1.8" />
        <path d="M2.5 13.5v-3h3" />
        <circle cx="8" cy="8" r="1.8" />
      </svg>
      <div class="feat-body">
        <div class="feat-t">自动扫描与监听</div>
        <div class="feat-d">目录变化自动增量入库；批量搬运期间保持监听并边落位边登记，结束后全量对账</div>
      </div>
    </div>
    <div class="feat">
      <svg class="feat-ico" viewBox="0 0 16 16" aria-hidden="true">
        <rect x="2.5" y="2.5" width="11" height="11" rx="2" />
        <path d="M5.5 10.5V8M8 10.5V5.5M10.5 10.5V7" />
      </svg>
      <div class="feat-body">
        <div class="feat-t">硬件自适应调度</div>
        <div class="feat-d">按 CPU/内存分档限流；可见缩略图优先，后台并发随系统压力自动升降</div>
      </div>
    </div>
  </div>

  <div class="about-label">数据与隐私</div>
  <ul class="about-points">
    <li>
      <svg class="pt-ico ok" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8.5 6.5 12 13 4.5" /></svg>
      照片、索引、缩略图全部保存在本机
    </li>
    <li>
      <svg class="pt-ico ok" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8.5 6.5 12 13 4.5" /></svg>
      账号与权限也保存在本机，无遥测、无第三方统计
    </li>
    <li>
      <svg class="pt-ico ok" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8.5 6.5 12 13 4.5" /></svg>
      仅在你主动同步或检查云端时直连 iCloud，不上传到第三方服务
    </li>
    <li>
      <svg class="pt-ico ok" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8.5 6.5 12 13 4.5" /></svg>
      删除直接作用于本地文件，不进系统回收站，重要内容请自行备份
    </li>
    <li>
      <svg class="pt-ico warn" viewBox="0 0 16 16" aria-hidden="true">
        <path d="M8 2.5 14.5 13.5H1.5L8 2.5Z" />
        <path d="M8 6.5v3M8 11.4v.1" />
      </svg>
      面向家庭网络设计，请勿暴露到公网
    </li>
  </ul>

  <div class="about-foot">技术栈：Vue 3 · Fastify · SQLite（FTS5）· sharp · ffprobe · icloudpd</div>
</template>

<style scoped>
/* ===== 关于页：身份卡 + 浅卡片信息展示（走公共语义令牌，见 DESIGN.md） ===== */
/* 应用名 + 版本徽章 + 一句话定位：名字对齐设置页主标题字号 */
.about-hero {
  margin: 0;
}
.about-app {
  display: flex;
  align-items: center;
  gap: 9px;
}
.about-app-name {
  color: var(--text-1);
  font-size: 15px;
  font-weight: 700;
  line-height: 1.35;
}
.about-ver {
  padding: 2px 8px;
  border: 1px solid color-mix(in srgb, var(--accent-strong) 35%, transparent);
  border-radius: 999px;
  background: color-mix(in srgb, var(--accent-strong) 8%, transparent);
  color: var(--accent-ink);
  font-family: ui-monospace, Consolas, monospace;
  font-size: 10.5px;
  font-weight: 600;
  line-height: 1.45;
}
.about-tagline {
  margin-top: 4px;
  color: var(--text-2);
  font-size: 11.5px;
  line-height: 1.55;
}

/* 简介：左侧蓝色竖线的引言形态，和上面的副标题拉开角色差 */
.about-intro {
  margin: 14px 0 18px;
  padding: 2px 0 2px 12px;
  border-left: 3px solid var(--accent-line);
  color: var(--text-2);
  font-size: 12px;
  line-height: 1.65;
}

/* 小节标签：与设置页其他区块标题同口径 */
.about-label {
  margin: 0 0 8px;
  color: var(--text-1);
  font-size: 12px;
  font-weight: 650;
}

/* 功能网格：两列浅卡片，图标 + 标题 + 说明；窄屏降为单列 */
.about-feats {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
  margin-bottom: 18px;
}
.feat {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  padding: 9px 10px;
  border: 1px solid var(--border-soft);
  border-radius: 8px;
  background: var(--surface-card);
}
.feat-ico {
  width: 16px;
  height: 16px;
  flex: 0 0 16px;
  margin-top: 1px;
  fill: none;
  /* 中性灰描边：图标只做视觉锚点，不用主题蓝——蓝色太像可点击的按钮 */
  stroke: var(--text-3);
  stroke-width: 1.4;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.feat-t {
  color: var(--text-1);
  font-size: 12px;
  font-weight: 600;
  line-height: 1.4;
}
.feat-d {
  margin-top: 2px;
  color: var(--text-2);
  font-size: 11.5px;
  line-height: 1.55;
}

/* 数据与隐私：单个浅卡片容器，绿勾表示承诺、黄三角表示提醒 */
.about-points {
  margin: 0;
  padding: 0;
  list-style: none;
  border: 1px solid var(--border-card);
  border-radius: 10px;
  background: var(--surface-card);
  overflow: hidden;
}
.about-points li {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  color: var(--text-1);
  font-size: 11.5px;
  line-height: 1.55;
}
.about-points li + li {
  border-top: 1px solid var(--border-soft);
}
.pt-ico {
  width: 14px;
  height: 14px;
  flex: 0 0 14px;
  fill: none;
  stroke-width: 1.8;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.pt-ico.ok {
  stroke: var(--ok);
}
.pt-ico.warn {
  stroke: var(--warn);
}

/* 底部技术栈：整行弱化但保持可读 */
.about-foot {
  margin-top: 16px;
  padding-top: 12px;
  border-top: 1px solid var(--border-soft);
  color: var(--text-3);
  font-size: 10.5px;
  line-height: 1.65;
  letter-spacing: 0.2px;
}

@media (max-width: 760px) {
  .about-feats {
    grid-template-columns: 1fr;
  }
}
</style>
