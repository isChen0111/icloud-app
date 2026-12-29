# DESIGN.md · iCloud 本地库前端设计规范

> 状态：现行 v0.17（2026-12-29），作为页面统一迁移的设计依据。  
> 适用范围：`web/src/` 下所有页面、弹窗、抽屉与设置页。  
> 参考样板：`web/src/components/SettingsView.vue` + `web/src/components/settings/PerformanceTab.vue`（性能与资源页）。  
> 事实源约定：全局 CSS 变量以 `web/index.html` 的 `:root` 为准；本文记录变量语义、组件规则与视觉约束，摘录的色值只为阅读方便。改 token 或组件规范时同步更新本文件。

---

## 1. 视觉主题与气质

- **固定浅色单主题**：不提供深色模式，不读取系统 `prefers-color-scheme`，不写 `[data-theme]` 分支；`html` 声明 `color-scheme: light`，保证输入框、滚动条等原生控件也不被系统深色模式带偏。
- **产品气质**：桌面端本地照片管理工具，接近 Apple / iCloud 的克制与清晰；信息密度可以高，但层级必须一眼可辨。不是营销落地页，不使用大插画、装饰性渐变或夸张动效。
- **层级手段优先级**：字号与字重 > 文字颜色深浅 > 边框与底色 > 阴影。绝大多数卡片靠 1px 描边和浅底色区分，不靠阴影堆叠。
- **状态语义固定**：
  - 蓝色 `accent`：品牌强调、选中、链接、可交互焦点；
  - 绿色 `ok`：正常、健康、完成；
  - 琥珀色 `warn`：待处理、提醒、压力偏高；
  - 红色 `danger`：错误、危险操作（如删除、失败），不得拿来当普通提醒色；
  - 紫色 `task-active`：后台任务正在执行中的动态指示点（照片库卡片），不用于交互强调或常规状态；等待重试切回琥珀 `warn`。
- **文案与术语**：面向用户使用统一、明确的中文术语；避免只写“交互缩略图”“后台缩略图”这类内部简称。性能相关固定口径见 `PerformanceTab.vue`（视口缩略图、照片库扫描、全库缩略图预热、共享并发池、总并发预算、重型解码上限、长任务上限）。

---

## 2. 颜色系统

### 2.1 全局令牌（`web/index.html` `:root`）

| 令牌 | 当前值 | 语义与用法 |
|---|---|---|
| `--bg-page` | `#f5f5f7` | 页面最底层背景 |
| `--bg-topbar` | `rgba(255, 255, 255, 0.72)` | 顶栏毛玻璃背景 |
| `--bg-float` | `rgba(255, 255, 255, 0.92)` | 吸顶条、悬浮面板背景 |
| `--bg-panel` | `#ffffff` | 卡片、弹窗、输入区域的主表面 |
| `--bg-field` | `rgba(0, 0, 0, 0.06)` | 输入框、普通按钮、导航项 hover 底色 |
| `--bg-field-hover` | `rgba(0, 0, 0, 0.1)` | 输入框聚焦、按钮更强 hover 底色 |
| `--bg-hover` | `rgba(0, 0, 0, 0.06)` | 通用 hover 底色 |
| `--bg-hover-strong` | `rgba(0, 0, 0, 0.12)` | 清除按钮等强 hover 底色 |
| `--bg-active` | `rgba(10, 132, 255, 0.14)` | 选中高亮浅蓝底 |
| `--bg-meta` | `rgba(0, 0, 0, 0.03)` | 卡片内信息条极淡底色 |
| `--text-1` | `#1d1d1f` | 主文字：标题、卡片标题、关键数字 |
| `--text-2` | `rgba(0, 0, 0, 0.55)` | 次级文字：说明、正文辅助信息 |
| `--text-3` | `rgba(0, 0, 0, 0.45)` | 弱化文字：提示、单位、placeholder；不单独承载关键信息 |
| `--border` | `rgba(0, 0, 0, 0.1)` | 全局分隔线、描边 |
| `--accent` | `#0a84ff` | 品牌强调色：进度、聚焦、选中、链接的填充与描边 |
| `--warn` / `--warn-bg` / `--warn-border` | `#a87515` / `rgba(255, 149, 0, 0.12)` / `rgba(255, 149, 0, 0.32)` | 待处理与提醒状态 |
| `--shadow` | `0 12px 32px rgba(0, 0, 0, 0.18)` | 浮层投影 |
| `--detail-bg` | `#f5f5f7` | 详情 / 实况 / 视频查看区背景 |
| `--detail-text-1/2` / `--detail-border` | `#1d1d1f` / `rgba(0, 0, 0, 0.55)` / `rgba(0, 0, 0, 0.12)` | 查看区文字与描边 |

### 2.2 语义扩展令牌（全局公共，定义于 `web/index.html` `:root`）

| 全局 token | 值 | 用途 |
|---|---|---|
| `--surface-card` | `#fcfcfd` | 次级卡片表面（比纯白白一点，减少大片纯白刺眼） |
| `--surface-card-hover` | `#ffffff` | 卡片 hover 表面 |
| `--surface-soft` | `#f7f8fa` | 卡片内浅底区块 / 空态 / 提示条 |
| `--border-card` | `#e4e7ec` | 主卡片描边 |
| `--border-soft` | `#edf0f4` | 卡片内部分隔线与内层小卡片描边 |
| `--accent-strong` | `#4384ee` | 选中态 / hover 强调蓝（导航选中、按钮 hover 边框与文字等） |
| `--accent-soft` | `#eaf2ff` | 蓝色浅底：选中徽标、提示 chip、结论条 |
| `--accent-ink` | `#2e68c7` | 浅蓝底上的强调文字（比 `--accent` 更深，保证小字可读） |
| `--accent-line` | `rgb(67 132 238 / 55%)` | 选中卡片描边 |
| `--ok` / `--ok-soft` | `#2d9d5f` / `#e9f7ef` | 健康、正常、完成状态 |
| `--danger` | `#d05245` | 错误、失败、危险操作；浅底用 `color-mix(in srgb, var(--danger) 12%, transparent)` 派生 |
| `--task-active` | `#6d5bd0` | 后台任务进行中的呼吸圆点（照片库卡片）；不用于交互强调 |
| `--warn-soft` / `--warn-line` | `#fff6e2` / `rgb(201 137 8 / 25%)` | 告警提示条底色 / 描边；告警文字沿用全局 `--warn` |
| `--chart-scan` | `#1d9a8a` | 图表/图例：照片库扫描 |
| `--chart-background` | `#7869dd` | 图表/图例：全库缩略图预热 |
| `--chart-idle` | `#e6ebf2` | 图表空槽位 |
| `--chart-shared` | `#9db9ea` | 共享池占用段 |
| `--chart-stripe-a` / `--chart-stripe-b` | `#e5b862` / `#f7e3b6` | 超出上限待消化斜纹（深/浅） |
| `--chip-bg` / `--chip-selected` | `#eef2f8` / `#dfebfe` | 中性徽标 / 选中徽标 |
| `--metric-bg` / `--metric-selected` | `#f1f4f8` / `#e5efff` | 指标小标签 / 选中指标小标签 |
| `--media-live` | `#ffd60a` | 实况照片按住播放时的激活徽标底色（文字沿用 `--text-1`） |

> 过渡说明：`PerformanceTab.vue` 的 `.pt-root` 暂时保留 `--pt-*` 旧变量名作为指向上述全局令牌的别名，确保样板页零视觉变化；新页面和新组件直接使用全局 token，不再新增 `--pt-*`。其他页面里遗留的硬编码颜色（如 `#4384ee`）在逐页迁移时替换为对应全局 token。

### 2.3 用色规则

1. 新代码不直接写十六进制、`rgb()` 或 `rgba()` 颜色（图表配色与一次性阴影除外）；优先使用全局/语义变量，需要透明度时用 `color-mix(in srgb, var(--token) N%, transparent)`。
2. 蓝色文字（如 chip、链接、选中态标题）用 `--accent-ink` 或同等深度的蓝；`--accent #0a84ff` 只用于填充、描边、进度和图标，不用于 11px 以下的小号正文。
3. 大块内容区域保持白 / 近白底；浅蓝底只用于选中态、结论条、优先级 chip，不能整页铺蓝。
4. 同一屏内颜色语义不能冲突：例如不要用绿色表示“正在等待”，也不要用红色表示“普通提醒”。
5. 禁用态用透明度（`opacity: 0.6`）或去饱和，不新造灰色 token；但“正在执行”状态不要靠变灰表达，应保留主色并配旋转指示。

---

## 3. 字体排版

### 3.1 字体族

```css
-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif;
```

- 中文与界面文案统一使用系统无衬线字体；不引入 Web Font。
- 代码 / 环境变量 / 路径等标识用 `ui-monospace, SFMono-Regular, Consolas, monospace`，字号比周围正文小 0.5~1px，并配浅底小圆角。

### 3.2 字号层级（设置中心 / 紧凑桌面面板口径）

| 角色 | 字号 / 字重 | 用途 |
|---|---|---|
| 页面主标题 | 15px / 700 | 设置页标题、`page-title` |
| 区块标题 | 12px / 650~700 | `section-title`、卡片组标题 |
| 卡片标题 / 强信息 | 11.5~12px / 650 | 卡片标题、条目标题 |
| 正文 | 11~12px / 400~500，行高 1.5~1.6 | 说明文字、表单值 |
| 紧凑辅助文字 | 10~10.5px / 400~500 | 副标题、表头、辅助说明 |
| 微标签 / 注释 | 9~9.5px | 单位、角标、非关键提示；不得作为唯一的关键信息载体 |
| 大数字 | 28px / 700 | 主指标（如当前并发上限） |
| 中数字 | 13~17px / 650~700 | 统计卡片、任务运行数 |

字号以 0.5px 为粒度，同一屏内不超过 5 个字号层级；不要为了“看得清”普遍加粗到 700，650 用于标题或关键数字即可。实时跳动的数字建议加 `font-variant-numeric: tabular-nums`，避免宽度抖动。

### 3.3 颜色与层级

- 标题、关键数字：`--text-1`
- 解释文字、标签值：`--text-2`
- 单位、辅助提示、脚注：`--text-3`
- 正文尽量不超过两行；长说明放在卡片底部的 summary / callout / `page-foot`，保持首屏扫读性。

---

## 4. 间距、圆角、阴影与层级

### 4.1 间距

- 以 4px 为基础网格，常用间距：`4 / 6 / 8 / 10 / 12 / 14 / 16 / 18 / 22 / 24px`。
- 设置面板内容区：`padding: 18px 22px 24px`。
- 区块（section）之间：`margin-top: 16px`；区块标题与内容之间：`8px`。
- 卡片组网格间距：`7~8px`；卡片内元素纵向间距：`3~6px`。
- 卡片内边距：紧凑卡片 `9~11px`，主面板 `11px 14px`。

### 4.2 圆角

| 级别 | 圆角 | 适用 |
|---|---|---|
| 小标签 / 小代码块 | 4~6px | chip、metric、env tag |
| 控件 / 内层小卡片 | 7~8px | 按钮、小 tile、提示条 |
| 标准卡片 | 10px | preset 卡片、stat 卡片、budget 卡片 |
| 弹窗 / 大面板 | 14px | 设置窗口、普通弹窗 |
| 胶囊 | 999px | 状态 pill、badge、进度标签 |

### 4.3 阴影与层级

- 静态卡片**不加阴影**，用 `1px solid var(--border-card)` 或 `--border` 分层。
- 仅有浮层使用阴影：
  - 弹窗 / 设置面板：`0 20px 60px rgb(0 0 0 / 22%)`
  - 轻浮层（日期面板、菜单）：`var(--shadow)`
  - 按钮等可点击控件：最多 `0 1px 2px rgb(15 23 42 / 4%)`
- 选中卡片不靠大阴影：使用 `1px` 蓝色描边 + `0 0 0 2px` 淡蓝外环 + 很浅的渐变底。
- 浮层层级统一从 `web/src/utils/layers.ts` 的 `Z` 取：`panel: 250` < `toast: 270` < `modal: 300` < `nested: 400`。不允许再写裸数字 `z-index`。

---

## 5. 组件规范

### 5.1 页面头部（Page Head）

- 左侧：标题（可带 `.page-chip` 小徽标）+ 一行说明（`.page-sub`，11.5px，`--text-2`）。
- 右侧：状态 pill（`.status-pill`，带 6px 圆点），用于展示当前整体状态（如“自动调度中”“正在降额”“视口缩略图优先”）。
- 页面头部下方若有只读/错误/加载状态，使用通栏 `.readonly-banner` / `.error-banner` / `.loading-box`，圆角 8px，字号 11px。

### 5.2 区块（Section）

```text
section
├─ section-head：左 section-title，右 section-hint（可选）
└─ 内容（卡片 / 网格 / 折叠面板）
```

- `.section-title`：12px / 650；`.section-hint`：10.5px / `--text-3`。
- 区块内部有多个同类卡片时使用 CSS Grid，桌面 3~4 列，窄屏降为 2 列或 1 列（见 §8）。

### 5.3 卡片与指标块

- **标准卡片**：`--surface-card` 底 + `1px --border-card` + 10px 圆角 + 9~12px 内边距。
- **主面板卡片**：可在顶部使用 `color-mix(in srgb, var(--accent) 4%, var(--surface-card))` 极淡蓝底作为头部，主体为近白底，中间用 `--border-soft` 分隔。
- **内层 tile**：8px 圆角、`--border-soft` 描边、`--surface-card` 或 `--surface-soft` 底；只在确实需要分组时使用，不叠三层以上边框。
- **统计卡**：标签（10px `--text-3`）→ 大数字（17px `700`）→ 说明（9.5px `--text-3`），数字与单位基线对齐，单位用 10px `500`。
- **指标小标签（metric）**：5px 圆角、9.5px 字号；选中时底色从 `--metric-bg` 切到 `--metric-selected`，文字切到 `--accent-ink`。

### 5.4 选择卡片（Preset / 单选卡片）

- 结构：标题行（单选圆点 + 名称 + 右对齐 badge）→ 描述（10.5px，两行以内）→ 底部 metrics（可换行）。
- 默认：`--surface-card` 底、`--border-card` 描边。
- hover（未禁用）：描边混入 35% accent，底色变纯白。
- 选中：`--accent-line` 描边 + 0 0 0 2px 淡蓝外环 + 极浅蓝渐变底；单选圆点显示 accent 内点；badge 与 metric 切到蓝色系。
- 禁用：`opacity: 0.72` + `cursor: not-allowed`；保存中：`opacity: 0.65`，仍保留点击区域尺寸避免布局跳动。
- 可点击卡片必须是 `<button type="button">`，并提供 `aria-pressed` 表达选中态。

### 5.5 按钮

- 全局按钮类定义在 `web/src/styles/ui.css`（`web/src/main.ts` 引入），页面与弹窗不再各自复制按钮基础样式。
- **普通按钮 `.ui-btn`**：高度 26px、圆角 7px、`--bg-panel` 底 + `--border` 描边 + `--text-1` 字（11px / 600）+ 极轻阴影；hover 描边与文字切 `--accent-strong`；`focus-visible` 2px 外环；disabled `opacity: 0.6`。
- **主按钮 `.ui-btn.ui-btn-primary`**：一屏只有一个主操作时使用淡蓝底（`color-mix(in srgb, var(--accent-strong) 8%, transparent)`）+ 蓝边（40%）+ 深蓝字 `var(--accent-ink)`；hover 底色加深到 15%；disabled 切回 `--bg-field` + `--text-3`。
- **危险按钮 `.ui-btn.ui-btn-danger`**：红色 40% 描边 + `--danger` 字 + 透明底，hover 8% 浅红底；仅用于删除、清理等不可逆动作，并必须配合二次确认弹窗。
- **次要无边框按钮 `.ui-btn.ui-btn-ghost`**：透明底无描边 + `--text-2` 字，hover 切 `--bg-hover` + `--text-1`，用于“清空选择”等低权重动作。
- **文本链接按钮**：无边框、无底色，`--accent` 颜色 + 600 字重，用于“重试”等次级动作。
- 按钮内图标由 `.ui-btn svg` 统一为 12px、`stroke-width: 2`、间距 5px；运行中禁用按钮保持 `opacity: 1` 并通过 spinner 表达进度。

### 5.6 状态徽标 / 胶囊（Pill & Badge）

- 状态 pill：999px 圆角、10.5px 字号、600 字重、圆点 6px。
  - 正常：`--ok-soft` 底 + `--ok` 字与边；
  - 强调 / 优先：`--accent-soft` + `--accent-ink`；
  - 压力 / 告警：`--warn-soft` + `--warn`。
- 轻徽标（badge / chip）：无边框或极浅描边，9.5px 字号；不可当作按钮使用（除非它本身就是可点击筛选 chip，此时需要 hover 与选中态）。

### 5.7 提示条 / 说明块（Callout）

- 用于解释规则、结论或状态原因（如“为什么当前是保守模式”）。
- 左侧 6px 圆点 + 10.5px 文字，行高 1.55；底色为 5% accent 混白，边框 20% accent 混 `--border-card`。
- 告警场景改用 `--warn-soft` / `--warn-line` / `--warn`。
- 不要用提示条承载主要操作按钮；操作按钮放在它所解释的内容附近或区块下方。

### 5.8 数据条 / 分段图（Segmented Bar）

- 由等高小格组成：`height: 10px`、`gap: 4px`、`border-radius: 3px`、每格 `flex: 1`。
- 颜色固定映射：视口缩略图 `--accent`，扫描 `--chart-scan`，全库缩略图预热 `--chart-background`，空闲 `--chart-idle`；图例必须与颜色一一对应。
- “超出新上限、待消化”状态使用琥珀斜纹，不用纯色，避免与正常运行混淆。
- 每根数据条上方必须有“名称 + 运行/上限”文字，不能只靠颜色表达含义。

### 5.9 表格（只读配置表）

- 表头 10px / 600 / `--text-3`，底部 `1px --border-card`；单元格 10px，行分隔用 `--border-soft`，最后一行去底线。
- 首列项目名用 `--text-2`，当前值用 `--text-1` + 650；环境变量名使用等宽字体小标签；来源列使用胶囊标签（预设推导为淡蓝，其他为中性灰）。
- 表格只读时不要做成可编辑输入框；若需修改，明确告诉用户去 `.env` 或对应设置入口，并说明是否需要重启。

### 5.10 折叠面板（高级配置 / Dev Card）

- 头部整行可点击，`<button>` + `aria-expanded`；左侧标题 + 只读 badge，右侧摘要（如“当前无覆盖”）+ 12px 箭头。
- 展开时箭头旋转 180°，头尾之间用 `--border-soft` 分隔；展开内容可包含说明块 + 表格，不嵌套新的带阴影卡片。

### 5.11 弹窗与设置中心外壳

- 使用 `ModalShell`（遮罩、ESC、滚动锁、层级统一由它处理）；不要自己重写遮罩关闭逻辑。
- 设置窗口：宽 `min(880px, calc(100vw - 48px))`，高 `min(600px, 90vh)`，固定高度避免切页时窗口跳动；圆角 14px，`1px --border` 描边，阴影 `0 20px 60px rgb(0 0 0 / 22%)`。
- 结构：header（标题 + 关闭）→ body（左导航 170px + 右内容面板 `flex: 1` 独立滚动）。
- 左侧导航分组标题使用 10.5px / 700 / `#64748b`，带 12px 线性图标；分组之间留 20px。导航项 12.5px，圆角 7px，hover 中性底，选中态为蓝字 `#4384ee` + 左侧 2px 竖线（不铺整块蓝色）。
- 任务执行中的导航项显示 12px 旋转指示器；遵循 `prefers-reduced-motion`，减少动效时改为静态描边。

### 5.12 行内操作表格（按库列表 / 详情大图缓存）

- 容器：`1px solid var(--border-card)`、圆角 10px、`overflow: hidden`。
- 表头：高 30px、`--surface-soft` 底、底部 `1px solid var(--border-card)`、10.5px / 600 / `--text-3`。
- 数据行：最小高 42px、`1px solid var(--border-soft)` 行分隔（末行去线）；首列库名 `--text-1` + 600，允许省略号；次要信息 `--text-2`，关键数字 `--text-1` + 650。
- 行内控件：下拉框与操作按钮统一 26px 高、7px 圆角、`--bg-panel` 底 + `--border` 描边；hover 描边与文字切 `--accent-strong`；focus 使用 `--accent-strong` 边 + `color-mix(in srgb, var(--accent-strong) 15%, transparent)` 2px 外环；disabled `opacity: 0.6`。
- 行内反馈：横跨整行，紧跟所属行下方；普通反馈 `10.5px / --text-3`，错误反馈 `--warn`；成功提示自动消失（约 2.4s），持续错误保留到下一次操作。
- 窄屏 `≤720px`：隐藏表头，首列标题独占一行，占用与保留期上下排列，操作按钮放右侧跨行居中。
- 参考实现：`web/src/components/settings/DetailCacheTab.vue`。

### 5.13 通知与反馈

- 页内保存反馈：底部居中 `.pt-toast`（深色半透明底 `rgb(29 29 31 / 90%)`，白字 11.5px，圆角 8px，最大宽 `min(460px, calc(100vw - 48px))`），成功 2.4s 自动消失，失败 4.2s 且用暗红底。
- 页面级错误：使用 `.error-banner` 展示原因 + 一个“重试”文本按钮，不让整页白屏。
- 空态 / 加载态：居中浅底盒 + 说明文案；不要用骨架屏模拟与实际布局不一致的高度。

### 5.14 摘要条 + 状态清单 + 动作栏（云端对齐检查）

- **摘要条**：`--surface-soft` 底 + `1px solid var(--border-card)` 描边 + 10px 圆角 + `10px 12px` 内边距；字号 11.5px、行高 1.55、`--text-2`；左侧 6px 状态圆点（普通 `--text-3`、成功 `--ok`、失败 `--danger`、运行中 `--accent` 并配 `prefers-reduced-motion` 降级）；结论徽标用胶囊：成功 `--ok-soft` / `--ok`，失败 12% `--danger` 混合浅底 / `--danger`。
- **状态说明清单**：`--surface-card` 底 + `1px solid var(--border-card)` 描边 + 10px 圆角；每行四列 `6px auto minmax(0,1fr) auto`（色点 / 类别 / 处置说明 / 状态标签），行间用 `--border-soft` 分隔，`10px 14px` 内边距；类别 12px / 600 / `--text-1`，说明 11.5px / `--text-2`。左侧色点只做三分类锚点（蓝=云端独有、琥珀=可清理、灰=待确认）；右侧状态标签只表达能否操作：可清理用 `--warn-soft` + `--warn`，仅展示 / 只读用 `--border-card` 描边 + `--text-3`。窄屏 `≤640px` 时说明文字落到下一行，色点列保持对齐。
- **动作栏**：横向 flex + `8px` gap + 允许换行；主次按钮统一 26px 高、7px 圆角、11px / 600，只有整页唯一主操作使用淡蓝强调；hover 只换描边和字色（`--accent-strong`），不改变按钮高度；运行中 disabled 保留 `opacity: 1` 并显示旋转指示器。
- 参考实现：`web/src/components/settings/CloudDiffTab.vue`。

### 5.15 关于 / 信息展示页

- 结构：身份条（应用名 15px / 700 + 版本徽章）→ 一句话定位（11.5px / `--text-2`）→ 左侧蓝线引言（12px / `--text-2` / 1.65）→ 小节标题（12px / 650 / `--text-1`）→ 功能区 → 数据与隐私清单 → 底部技术栈。
- **版本徽章**：胶囊形、等宽字体 10.5px / 600；边框 `color-mix(in srgb, var(--accent-strong) 35%, transparent)`，底色 `color-mix(in srgb, var(--accent-strong) 8%, transparent)`，文字 `--accent-ink`。
- **引言**：左侧 `3px solid var(--accent-line)` 竖线，`12px` 左内边距；不用整块底色，避免抢正文层级。
- **功能网格**：两列 `minmax(0, 1fr)`、`8px` 间距；每项为浅卡片（`--surface-card` 底 + `--border-soft` 描边 + 8px 圆角 + `9px 10px` 内边距）；图标 16px 中性灰描边，标题 12px / 600 / `--text-1`，说明 11.5px / 1.55 / `--text-2`。视图宽度 `≤760px` 时降为单列。
- **数据与隐私清单**：单个浅卡片容器（`--surface-card` 底 + `--border-card` 描边 + 10px 圆角 + `overflow: hidden`）；每行 `8px 12px` 内边距、11.5px 字号、行间 `--border-soft` 分隔；承诺项图标 `--ok`，提醒项图标 `--warn`。
- **页脚**：顶部 `--border-soft` 分隔，10.5px / `--text-3` / 1.65。
- 参考实现：`web/src/components/settings/AboutTab.vue`。

### 5.16 云端空间释放页

- **摘要卡**：两行当前事实（云端备份目录视频数/容量、本地导入目录视频数）合并为一个 `--surface-soft` 卡 + `--border-card` + 10px 圆角；行间 `--border-soft`；标签 11.5px / `--text-2`，数值 12px / 650 / `--text-1`，数字用 `tabular-nums`。
- **动作区**：说明 11.5px / 1.55 / `--text-2`；整页唯一主按钮（打开空间释放窗口）用淡蓝主按钮口径（8% `--accent-strong` 底 + 40% 描边 + `--accent-ink` 字），其余内联按钮用 26px / 7px 白底中性按钮；提示 10.5px / `--text-3`，警告 `--warn`。
- **运行中提示条**：浅蓝底（5% `--accent-strong` 混 `--bg-panel`）+ 20% 混色描边 + 8px 圆角；6px 圆点 `--accent` 脉冲并遵循 `prefers-reduced-motion`。
- **进度卡**：`--surface-card` + `--border-card` + 10px 圆角；标签 11px / `--text-2`，数值 600 / `--text-1`；进度条 6px、`--chart-idle` 底、`--accent` 填充，动效在减少动效模式关闭。
- **待补搬 / 失败提示**：`--danger` 派生 8% 浅底 + 22% 描边 + 8px 圆角；提示句用 `--danger`，文件清单保持 `--text-1`，大小/错误/省略说明用 `--text-3`，避免整块红字降低可读性。
- **规则说明**：浅卡片承载，10.5px / 1.65 / `--text-2`，不再用 `--text-3` 写多行说明；窄屏 `≤640px` 时摘要行改为标签在上、内容在下，待补搬操作换行。
- 参考实现：`web/src/components/StorageView.vue`。

### 5.17 操作窗口（云端对齐检查 / 空间释放）

- **窗口外壳**：固定高度的大操作窗使用 `width: min(1040px, 96vw)`、`height: min(760px, 94vh)`、`14px` 圆角、`--bg-panel` 底、`1px --border-card` 描边、阴影 `0 20px 60px rgb(0 0 0 / 22%)`；内部按“头部 → 状态条 → 摘要 → 主体列表 / 预览 → 底部操作条”纵向分层，分隔线用 `--border-card`。
- **顶部状态条**：默认 `--surface-soft` 底；运行中为 5% `--accent-strong` 混白；错误 / 告警用 `--warn-soft` + `--warn`；成功文字 `--ok`，失败文字 `--danger`；加载指示器使用 `--accent` 并在减少动效模式下停转。
- **摘要卡**：四列 `minmax(0, 1fr)`、`--surface-card` + `--border-card` + 10px 圆角；可点击卡片 hover 为 35% accent 描边 + 纯白底，选中为 `--accent-line` + `--accent-soft`，数字用 `tabular-nums`；云端 / 本地 / 待确认数字分别用 `--accent-ink` / `--danger` / `--warn`。
- **列表与预览**：表头 `--surface-soft` 底、10.5px / 600 / `--text-3`；行分隔 `--border-soft`，选中行 `--accent-soft`；缩略图 46px、8px 圆角、`--border-soft` 描边；预览侧说明块用 `--surface-soft` + `--border-soft` + `--text-2` 行高 1.55。
- **底部操作条**：消息区占据剩余宽度（`min-width: 120px`）；按钮统一 26px / 7px 圆角 / 11px / 600；危险按钮用 `--danger` 40% 描边 + 红字，hover 8% 浅红底，不使用实心大红；运行中禁用保持透明与 loading 文案，不改变尺寸。
- **二次确认**：`min(420px, 100%)` 卡片，`--border-card` + 14px 圆角 + 公共浮层阴影；事实清单用 `--surface-soft` + `--border-soft`；不可恢复提醒用 `--danger`；按钮与全站 26px / 7px 口径一致。
- **窄屏**：`≤860px` 预览列隐藏、摘要降两列；`≤640px` 收紧左右内边距、隐藏次要日期标签、底部消息独占一行、操作按钮允许换行。
- 参考实现：`web/src/components/CloudDiffDialog.vue`。

#### 5.17.1 空间释放窗口补充

- **筛选工具条**：下拉框与按钮统一 26px 高 / 7px 圆角；已选计数 `tabular-nums`，达到上限用 `--warn` + 600；次要解释用 10.5px `--text-3`。
- **候选列表**：表头 `--surface-soft` + `--border-card`；行分隔 `--border-soft`，hover `--surface-soft`，选中 `--accent-soft`；缩略图 36px / 6px 圆角；待补搬标签与问题徽标统一用 `--danger` / `--warn` 浅底胶囊；右侧预览蒙层按钮使用中性黑蒙层 + 白图标。
- **待迁移篮**：`--surface-card` 底，头部 `--surface-soft`，左右标签栏用 `--border-card` 分隔；移除按钮 hover 切 `--danger`；说明按 `--text-2` 表达，避免整块 `--text-3` 长文。
- **运行与进度**：运行遮罩盖住整窗；卡片 `min(420px, calc(100% - 40px))`、14px 圆角、公共浮层阴影；进度条 6px、`--chart-idle` 底、`--accent` 填充；不确定进度用 34% 宽滑块（不再用 `!important` 覆盖内联宽度，改为不确定态不写内联 width）；旋转环在减少动效模式下停转。
- **确认与预览**：确认卡片 `min(460px, calc(100% - 40px))`、14px 圆角 + `--border-card`；知情同意项必选，告警块 `--warn-soft` + `--warn-line` + `--warn`；视频预览层独立遮罩，视频画布可保留纯黑背景。
- **窄屏**：`≤860px` 待迁移篮缩到 260px；`≤700px` 列表与待迁移篮上下排布、窗口留 12 / 24px 边距，待迁移篮最高 42%。
- 参考实现：`web/src/components/VideoMigrateDialog.vue`。

### 5.18 用户与照片库页

- **页头**：标题 15px / 700 + 一行说明 12px / `--text-2`，右上「新建账号」使用 `.ui-btn.ui-btn-primary`；窄屏允许换行。
- **用户列表**：每行 `--surface-card` + `--border-card` + 10px 圆角；整行可点击头部 hover `--surface-soft`，补 `focus-visible` 内描边；展开区顶部 `--border-soft`，左内边距 36px（窄屏收到 14px）。
- **身份与状态**：自己 / 角色用中性胶囊 `--bg-meta` + `--text-2`，超管角色用 `--accent-soft` + `--accent-ink`；在线 `--ok`；初始密码用 10% `--danger` 浅底 + `--danger` 字。
- **照片库行**：`--surface-soft` + `--border-soft` 描边 + 8px 圆角，允许换行；「转移」使用全局 `.ui-btn`，账号只有一个时按原逻辑禁用；「设置新密码」用中性按钮、「删除账号」用 `.ui-btn.ui-btn-danger`。
- **弹窗**：`min(420px, 100%)`、14px 圆角、`--border-card` + 公共浮层阴影；字段输入框 32px 高 / 7px 圆角 / 白底描边，focus-visible 为 `--accent-strong` 边 + 15% 淡蓝外环；说明 11.5px / 1.6 / `--text-2`。
- **删除确认与库去向**：告警文案用 8% `--danger` 浅底 + 22% 描边 + `--danger`；库去向块用 `--surface-soft` + `--border-soft` + 10px 圆角，库名用白底胶囊；确认按钮为危险按钮，取消为中性按钮。
- 参考实现：`web/src/components/settings/UsersTab.vue`。

### 5.19 照片库管理页

- **页头与空态**：标题 15px / 700 + 说明 12px / `--text-2`；空态 `--text-3`，行内文字按钮用 `--accent`，hover 转 `--accent-strong` 并提供 2px `focus-visible` 外环。
- **库卡片**：`--surface-card` + `--border-card` + 10px 圆角；当前库使用 `--accent-line` 描边、1px 淡蓝同心内环与极浅蓝渐变底，不再叠普通阴影；状态胶囊 20px 高 / 999px 圆角，当前 `--accent-soft` + `--accent-ink`，正常 / 告警 / 未激活分别用 `ok` / `warn` / 中性灰口径。
- **卡片后台任务状态**：标题行「已链接」胶囊之后内嵌展示该库当前主导任务（导入 > 同步 > 云端对齐 > 迁移 > 扫描；等待重试显示「等待重试」），空闲不显示；使用 7px `--task-active` 呼吸圆点（外圈扩散淡出，2s 循环）+ 11px / 600 `--text-1` 深色文字；不使用底色胶囊、边框、分隔线、旋转圆环或省略号；等待重试时圆点与文字切 `--warn`；`prefers-reduced-motion` 下关闭呼吸动画。
- **卡片头部与菜单**：授权主操作使用 `.ui-btn.ui-btn-primary`，更多操作为 `.ui-btn.ui-btn-ghost` 方形图标按钮；下拉菜单 `--bg-panel` + `--border-card` + `--shadow`，hover 走 `--accent-soft`，危险项 hover 用 8% `--danger`。
- **统计与目录信息**：总量 12px / 600 / `--text-2`，明细 11px；来源拆解用 1px `--border-card` 竖线 + 9px 缩进；路径行等宽字体 `--text-2`，标签 `--text-3`，复制按钮 22px 高轻量描边；提示气泡 `--bg-panel` + `--border-card` + `--shadow`，路径名保持 10.5px。
- **动作栏与非激活态**：激活库动作栏顶部分隔 `--border-soft`，导入与同步按钮统一 `.ui-btn`；非激活库用 `--surface-soft` 底 + 1px 虚线 `--border-card`，切换按钮为 `.ui-btn.ui-btn-primary` 并右对齐，错误文案 `--danger`。
- **同步配置与日志**：两块并级配置卡 `--bg-panel` + `--border-card` + 10px 圆角；输入框 28px 高，focus 为 `--accent-strong` 边 + 15% 淡蓝外环；开关 34×20、开启 `--accent`、滑块白底；运行日志改为浅色代码面板 `--surface-soft` + `--border-card` + `--text-2` 等宽字体，不再保留暗色终端底。
- **删除确认弹窗**：`min(420px, 100%)`、14px 圆角、`--border-card` + 公共浮层阴影；取消用 `.ui-btn`，危险操作为 `.ui-btn.ui-btn-danger`；激活态仍为描边，二次确认 armed 态改为 `--danger` 实心 + 白字并保留一次弹跳（减少动效下关闭）。
- **窄屏**：`≤640px` 路径行标签独占一行、复制按钮不再强制右推，配置字段与输入框撑满整行，动作栏与弹窗操作按钮允许换行。
- 参考实现：`web/src/components/settings/LibsTab.vue`。

### 5.20 库管理关联组件与弹窗

- **共享同步按钮**：主按钮、已选待执行、执行中取消三态统一复用 `.ui-btn`（默认 / `.ui-btn-primary` / `.ui-btn-danger`）；保持 26px 高、`min-width: 138px`（取消态 64px）防跳动；执行中「收尾中…」禁用态保持淡蓝底与可读性，不做成灰暗禁用；菜单 `--bg-panel` + `--border-card` + `--shadow`，hover `--accent-soft`；行内进度条用 `--accent` 派生渐变。
- **导入弹窗**：窗口 `min(468px, 100%)`、14px 圆角、`--border-card` + 公共浮层阴影；分段页签选中 `--bg-panel` + `--accent-ink`；输入框 32px 高 / 7px 圆角，focus 为 `--accent-strong` 边 + 15% 淡蓝外环；文件夹选择虚线框用 `--accent-strong` 派生色，已选用 `--ok-soft` + `--ok`；进度条 `--chart-idle` 底 + `--accent` 填充；失败清单 `--surface-soft` 标题 + `--danger`；底部按钮统一 `.ui-btn` / `.ui-btn-primary`。
- **疑似重复确认弹窗**：`min(720px, 100%)`、14px 圆角、`--border-card` + 公共浮层阴影；页签选中 `--accent-soft` + `--accent-ink`；缩略图带 `--border-soft` 描边；成对操作全部中性 `.ui-btn`（「不是同一张」用 ghost），删除副本与内联确认的最终删除用 `.ui-btn.ui-btn-danger`；内联确认条为 8% `--danger` 浅底 + 22% 描边；成功提示用 `--ok-soft` + `--ok`。
- **新建照片库引导**：`min(480px, 100%)`、14px 圆角、`--border-card` + 公共浮层阴影；步骤条当前项 `--accent-ink`、完成项 `--ok`；输入框 32px 与其它弹窗一致；来源卡片 `--surface-card` + `--border-card` + 10px 圆角，完成态为 `--ok` 浅底与描边；标签胶囊 999px 圆角；所有按钮改用 `.ui-btn`，进度/成功/告警色统一走 `--accent` / `--ok` / `--warn` / `--danger`。
- **窄屏与动效**：弹窗在 `≤480px` / `≤560px` 收紧内边距并允许按钮换行；所有循环动画（spinner、进度条、脉冲）与过渡在减少动效模式下关闭。
- 参考实现：`web/src/components/SyncButton.vue`、`web/src/components/ImportDialog.vue`、`web/src/components/settings/DuplicateReviewDialog.vue`、`web/src/components/OnboardingView.vue`。

### 5.21 设置中心外壳与基础反馈

- **设置窗口**：`min(880px, calc(100vw - 48px))`、`height: min(600px, 90vh)`、14px 圆角、`--border-card`、公共浮层阴影；头部 14px / 700 标题 + 26px 关闭按钮，关闭按钮 hover `--bg-hover`、focus-visible 2px `--accent-strong` 外环。
- **左侧导航**：170px 宽、右侧 `--border-card` 分隔；分组标签用 `--text-3` / 10.5px / 700；导航项无底色、hover `--bg-field`、选中为 `--accent-ink` + 左侧 2px `--accent` 竖线，focus-visible 内描边；预设小胶囊在选中项内改用 `--accent-soft` + `--accent-ink`；运行中小图标使用 `--accent` 并在减少动效下停转。
- **内容面板**：`padding: 18px 22px 24px`、`overflow: auto`、`min-width: 0`；窄屏 `≤700px` 左右结构改为上下结构，导航横向滚动并隐藏分组标题。
- **基础反馈（ErrorBox）**：danger / warn / info 分别使用 `--danger` / `--warn` / `--text-2`；带框形态分别使用 28% `--danger` 描边 + 8% 浅底、`--warn-line` + `--warn-soft`、`--border-card` + `--surface-soft`，不再写死红 / 琥珀色。
- **遮罩骨架（ModalShell）**：保持中性遮罩 `rgb(0 0 0 / 42%)` 与 24px 安全边距，不引入主题相关颜色；卡片外观仍由各弹窗按 §5.17~§5.20 约束。
- 参考实现：`web/src/components/SettingsView.vue`、`web/src/components/base/ErrorBox.vue`、`web/src/components/base/ModalShell.vue`。

### 5.22 主界面顶栏与资源状态浮层

- **顶栏**：沿用 44px 高、`--bg-topbar` 毛玻璃底与 760px 窄屏单行布局；资源状态触发按钮 hover / 展开使用 `--accent-soft` + `--accent-ink`，状态色统一为 `--accent-strong`（进行中）、`--ok`（完成）、`--warn`（提醒）、`--danger`（错误）、`--text-3`（空闲）；`dup-hint` 继续使用 `--warn*` 令牌。
- **资源状态浮层**：`410px` 宽、`--bg-panel` + `--border-card` + 公共浮层阴影；各行图标底色由对应语义色 12% `color-mix` 派生；进度条填充 `--accent-strong`；失败项 / 危险操作 `--danger`；同步提示圆点区分 `--accent-strong` / `--warn` / `--ok` / `--danger`；重新链接按钮使用 `--warn-bg` + `--warn-border` + `--warn`。
- **右侧菜单**：照片库下拉、用户菜单统一 `--bg-panel` + `--border-card` + 公共浮层阴影与 11px 圆角；当前库使用 `--accent-soft` 底与 `--accent-strong` 勾选；危险菜单项使用 `--danger` 与 10% 浅红 hover；顶栏图标按钮 hover 为 `--accent-soft` + `--accent-ink`。
- **交互状态**：所有顶栏触发按钮、菜单项、行内链接按钮补 `focus-visible` 2px `--accent-strong` 外环；`prefers-reduced-motion` 下关闭 spinner、脉冲圆点、进度过渡与图标缩放。
- 参考实现：`web/src/components/Topbar.vue`。

### 5.23 登录、认证与确认流程

- **登录页**：`--bg-page` 全屏居中卡片，卡片 `--border-card` + `--shadow`；输入框 focus 为 `--accent-strong` 描边 + 14% 淡蓝外环；主操作复用 `.ui-btn.ui-btn-primary`，取消操作复用 `.ui-btn`，登录页按钮保留 38px 高与整行宽度。接管确认沿用同一对按钮，不新增第三种样式。
- **认证弹窗**：`min(430px, 100%)`、14px 圆角、`--border-card` + 公共浮层阴影；步骤条当前项 `--accent-strong`、完成项 `--ok`；输入框聚焦同上，禁用态 `--bg-field` + `--text-3`；结果态成功使用 `--ok-soft` + `--ok`，失败使用 `--danger` 派生浅底 + `--danger`；底部按钮统一 `.ui-btn` / `.ui-btn-primary`（30px 高），关闭按钮补 hover 与 focus-visible。
- **修改密码弹窗**：`min(380px, 92vw)`、`--border-card` + `--shadow`（补上此前缺少的描边与阴影）；错误提示 `--danger`，底部按钮复用 `.ui-btn` 体系并保留 34px 高。
- **二次确认 / 失败清单**：`ConfirmDialog` 图标 `--accent-soft` + `--accent-ink`，按钮 `.ui-btn` 等宽 36px；`ThumbFailuresDialog` 窗口 `--border-card` + `--shadow`，页签选中 `--accent-soft` + `--accent-ink`，行分隔 `--border-soft`，重试按钮 `.ui-btn.ui-btn-primary`。
- **顶部浮层提示**：`App.vue` 的操作失败条统一 `--danger` 派生 30% 描边 + 顶栏底色混合，初始密码提示条统一 `--warn-border` + `--warn`；保持 fixed 浮层不参与布局流，并补 focus-visible 与减少动效。
- 参考实现：`web/src/views/LoginView.vue`、`web/src/components/AuthDialog.vue`、`web/src/components/ChangePasswordDialog.vue`、`web/src/components/ConfirmDialog.vue`、`web/src/components/ThumbFailuresDialog.vue`、`web/src/App.vue`。

### 5.24 照片墙与日期导航

- **照片墙工具栏 / 搜索条**：底边统一 `--border-card`；日期导航按钮与搜索清除、来源 / 类型筛选、删除按钮补 `focus-visible`；缩略图尺寸滑块使用 `--accent`；吸顶日期条保持 `--bg-float` + `--border-card`，圆点 `--accent-strong`；搜索框聚焦描边 `--accent-strong`，搜索失败重试使用 `.ui-btn`。
- **分段筛选与删除入口**：来源 / 类型分段控件保持白底滑块，选中项阴影用 `--text-1` 12% `color-mix`；有选中项时删除按钮为 `--accent-strong` 图标 + 12% 浅蓝底，并显示 `--accent-strong` 选中计数。
- **网格单项**：待删除遮罩用 `--text-1` 35% `color-mix`，加载环为白色（`--bg-panel`）；LIVE / 时长 / 来源徽标使用深色半透明底（`--text-1` 45%~55% `color-mix`）+ `--bg-panel` 文字；选中态为 3px `--accent-strong` 描边 + 10% 淡蓝底，左上角对勾实心 `--accent-strong`。
- **日期导航面板**：`--bg-panel` + `--border-card` + `--shadow`；年份选中为 `--accent-strong` 底 + `--bg-panel` 文字；月份缩略图卡片默认 `--border-card` 描边，选中 2px `--accent-strong` 外环，hover 轻微放大并在减少动效下取消。
- 参考实现：`web/src/components/GridScroller.vue`、`web/src/components/GridItem.vue`、`web/src/views/GridView.vue`、`web/src/components/DateNavPanel.vue`。

### 5.25 详情页、信息抽屉与全局反馈

- **详情页**：沿用 `--detail-*` 背景 / 文字 / 描边变量；返回、信息、删除按钮补 `focus-visible`；信息 / 删除图标使用 `--accent-strong`，信息按钮激活态为实心 `--accent-strong` + `--bg-panel` 字；左右切换浮层使用 `--text-1` 45% / 70% 半透明底 + `--bg-panel` 箭头；大图淡入与过渡在减少动效下关闭。
- **信息抽屉**：`--bg-panel` + 左侧 `--border-card` 描边 + 方向阴影；类型标签 `--accent-soft` + `--accent-ink`；行分隔使用 `--border-soft`；关闭按钮补 `focus-visible`；滑入动画在减少动效下关闭。
- **实况照片**：默认 LIVE 徽标为 `--text-1` 50% 半透明底 + `--bg-panel` 字；按住播放激活态使用 `--media-live` 黄色底 + `--text-1` 字；操作提示条为 `--text-1` 45% 半透明底 + `--bg-panel` 字；spinner 与过渡在减少动效下关闭。
- **删除确认弹窗**：`--bg-panel` + `--border-card` + `--shadow`；垃圾桶图标使用 `--danger` 12% 浅底 + `--danger`；云端危险计数与勾选确认区统一 `--danger`（确认区 6% 浅底）；按钮复用 `.ui-btn` 与 `.ui-btn.ui-btn-danger`，保留测试依赖的 `.danger` 类名。
- **全局通知（ToastHost）**：`--bg-panel` + `--border-card` + 轻阴影 + `--shadow`；图标底色按语义由 `--ok` / `--warn` / `--danger` / `--accent-strong` 的 13%~16% `color-mix` 派生；链接 `--accent-ink`、关闭 `--text-3`，补 `focus-visible`；加载走条使用 `--accent`，减少动效下停止旋转与走条动画。
- 参考实现：`web/src/views/DetailView.vue`、`web/src/components/detail/InfoPanel.vue`、`web/src/components/detail/LivePhoto.vue`、`web/src/components/DeleteConfirm.vue`、`web/src/components/ToastHost.vue`。

---

## 6. 页面骨架与信息优先级

推荐设置页 / 工具页按以下顺序组织：

1. **页头**：我在哪（标题 + chip）→ 一句话说明这页做什么 → 当前总体状态。
2. **核心决策区**：当前唯一需要用户选择或确认的模式/预设（如“使用模式”三张卡片），放在最上面。
3. **当前事实区**：设备/库的基础指标（如“本机概况”）。
4. **实时过程区**：运行中数据与趋势（如“实时并发预算”）。
5. **辅助解释区**：自动规则、安全阀等较低频信息。
6. **只读高级区**：默认折叠，展开后才展示环境变量与底层参数。
7. **页脚口径**：一段 `page-foot` 说明数据范围、是否即时生效、例外规则。

原则：**结论与选择在上，细节与来源在下；实时数据与静态说明分离；危险/高级操作默认收起。**

---

## 7. 交互与动效

- 交互反馈时间：hover / 选中过渡 0.15~0.18s ease；状态切换不弹跳、不缩放。
- 可点击元素必须有 hover、disabled、focus-visible 三种状态；focus-visible 使用 2px accent 外环（不要只靠颜色变化）。
- 运行中 / 保存中：保留元素尺寸，使用透明度 + 小 spinner 表达，避免按钮变灰变小导致整行跳动。
- 所有循环动画必须包在 `@media (prefers-reduced-motion: reduce)` 中降级为静态显示。
- 切换安全预设等即时生效设置：点击后原地反馈“已切换到「XX」预设，对之后派发的任务生效”，不整页刷新、不要求确认弹窗。

---

## 8. 响应式

- 主目标宽度：桌面 1200px 以上；设置面板常见宽度 880px。
- 断点：`max-width: 760px`。
  - 3 列 / 4 列网格降为 2 列：preset-grid、overview-grid、task-rows、wait-strip、sample-grid；
  - 两列卡片网格降为 1 列：安全阀卡片、关于页功能网格（about-feats）；
  - 主面板的左右结构（如 budget-overview 的 hero + side）改为上下堆叠，分隔线从左侧竖线改为顶部横线。
- 所有网格列使用 `minmax(0, 1fr)`，防止长文本把列撑破；长标签允许换行或省略，不能撑出横向滚动条。
- 弹窗高度使用视口约束（如 `min(600px, 90vh)`），小屏时内容在面板内部滚动。

---

## 9. Do's and Don'ts

### Do

- 用语义变量写样式；新增语义色先补 token，再在组件里引用。
- 用“边框 + 浅底”表达层级；只有浮层才加阴影。
- 同一行并排多个操作按钮时保持中性统一外观，主次交给文案与位置；只有整页唯一主操作才用蓝色强调。
- 状态同时用文字/图标/颜色表达，保证色弱用户也能分辨。
- 卡片选中态用蓝色描边 + 淡蓝外环，而不是整块深蓝填充。
- 复杂区块先给结论/一句话解释，再给数字、图表和明细。
- 修改公共视觉模式时，以性能与资源设置页为样板同步验证。

### Don't

- 不新增深色样式、主题切换按钮、`[data-theme]` 选择器或主题持久化逻辑。
- 不直接写死新颜色（除图表专用色与一次性阴影，且优先 `color-mix` 派生）。
- 不堆叠“卡片里再套带阴影卡片”，不滥用渐变大背景。
- 不用红色做普通提醒，不用绿色表达等待/进行中。
- 不用 9px 以下小字承载唯一关键信息；不用 `--text-3` 写长段正文。
- 不把可点击的 `div` 当按钮；交互元素使用 `<button>` / `<input>` 并提供可访问属性。
- 不自行发明浮层 `z-index` 数字，统一引用 `Z`。
- 不把营销落地页的大标题、大留白、装饰插画套进高密度工具界面。

---

## 10. 给 AI / 开发者的执行清单

新增或改页面时，按顺序检查：

1. 是否只使用 `web/index.html` 的 `:root` 变量和本文档定义的语义色？是否有新增硬编码颜色？
2. 页面头部、区块标题、卡片、内层 tile 的间距/圆角是否遵循 §4？
3. 是否覆盖了 hover / disabled / focus-visible / loading / empty / error 这些状态？
4. 实时数字是否稳定宽度、是否有单位、是否有“运行 / 上限”这类明确口径？
5. 用户文案是否避免内部术语简称，是否说明了“即时生效 / 需要重启 / 只影响后续任务”等边界？
6. 小屏（≤760px）是否不横向溢出，网格是否按 §8 降列？
7. 是否遵循固定浅色主题，没有恢复任何深色模式代码或文档？
8. 改动视觉共用规则时，是否同步更新本文件和样板页？

---

## 11. 迁移记录与后续可选（阶段二已落地）

- [x] 将 `PerformanceTab.vue` 中 `--pt-*` 语义色抽取到 `web/index.html` 的 `:root` 全局公共令牌；样板页暂以 `--pt-*` 别名过渡，视觉零变化。
- [x] 迁移「详情大图缓存」页（`DetailCacheTab.vue`）为第一个页面样板：清掉不存在的 `--bg-soft` / 硬编码 `#4384ee` / `#b07400`，摘要条、表格、下拉框、行内按钮对齐公共 token 与本规范 §5.12。
- [x] 迁移「云端对齐检查」页（`CloudDiffTab.vue`）：清掉 `--bad` 与硬编码蓝/琥珀/红，补充 `--danger` 全局 token；摘要条、三类结果清单、主次动作栏对齐本规范 §5.14，并补窄屏布局。
- [x] 迁移「关于」页（`AboutTab.vue`）：清掉硬编码蓝/绿/琥珀，版本徽章、引言、功能网格与隐私清单改为浅卡片并统一字号，窄屏降为单列（§5.15）。
- [x] 迁移「云端空间释放」页（`StorageView.vue`）：清掉实心蓝主按钮、`#b07400`、四种手写红与 `!important`；统计行合并为摘要卡，运行中/进度/待补搬/规则改为统一卡片与 `--danger` 派生色（§5.16）。
- [x] 抽取公共操作按钮样式到 `web/src/styles/ui.css`（`.ui-btn` / `.ui-btn-primary` / `.ui-btn-danger` / `.ui-btn-ghost`），并在三张入口页、两个操作窗口及设置中心组件中复用。
- [x] 完成设置中心及其直接关联弹窗 / 子组件的视觉统一（2026-12-21）：云端对齐检查窗口与空间释放窗口（§5.17）、用户与照片库页（§5.18）、照片库管理页（§5.19）、共享同步按钮 / 导入 / 疑似重复 / 新建照片库引导（§5.20）、设置外壳与基础反馈（§5.21）；设置范围内无硬编码语义色与深色主题遗留，仅保留中性阴影、遮罩与视频画布例外。
- [x] 完成主界面外壳与认证流程视觉统一（2026-12-21）：顶栏与资源状态浮层 / 下拉菜单（§5.22）、登录页 / 认证弹窗 / 修改密码 / 二次确认 / 预览图失败清单 / 顶部浮层提示（§5.23）；上述文件无硬编码颜色与 `!important` 遗留。
- [x] 完成照片墙与详情区视觉统一（2026-12-21）：照片墙 / 搜索条 / 网格项 / 日期导航（§5.24）、详情页 / 信息抽屉 / 实况照片 / 删除确认 / 全局通知（§5.25）；范围内文件无硬编码颜色与 `!important` 遗留。
- [ ] 抽取其余通用结构：`page-head` / `section-head` / `card` / `metric-tile` / `callout` / `status-pill` 等到公共组件或公共样式（**已决定跳过，2026-12-21**：当前结构重复尚不稳定，用户确认暂不实施；后续若稳定重复明显增多再重新评估）。