# Changelog

本文件由 `bun run release:patch`（及 minor/major 变体）自动维护：
发版时把 `Unreleased` 小节归档为新版本，手工只管往 `Unreleased` 里加条目。
版本号规则见 `.agents/rules/version_control.md`，事实源为 `package.json`。

格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
日期为发版当日（UTC+8）。

## [Unreleased]

### Added
<!-- 日常开发把条目写在这里（- 开头一行一条），发版时自动归档；注释行不计入归档 -->

## [0.4.1] - 2026-12-31

### Added
- **升级至 `@yitom/genui-core@0.2.0` 与 `@yitom/genui-react@0.2.0`**：
  - 接入宿主扩展按需配置与模型提示词自动裁剪：`shared/gen-ui.ts` 导出 `selectGenUiDefinitions`、`createAutumnFlowGenUiLibrary` 与 `buildAutumnFlowGenUiPrompt`，`present_gen_ui` MCP 工具说明改为自动派生自 `AUTUMNFLOW_GEN_UI_LIBRARY.toolDescription`，消除手工同步清单。
  - `Heatmap` 扩展组件抽离为独立懒加载 chunk（`createLazyGenUiCatalog` + `preloadAutumnFlowGenUiExtensions`），主 GenUI 卡片加载时不阻塞首屏，命中热力图时自动预加载与并发去重。
  - 接入单消息级 `GenUiQueryCache` 请求复用与宽画布 `tools` / `dataSource` 透传：同卡展开宽画布或重复查询直接命中缓存且不同卡 ID 严格隔离，随消息宿主卸载自动清理。

### Fixed
- **根治 Linux 系统包（deb/rpm/pacman）「重启并更新」窗口消失不重启问题**：
  - 绕开 `electron-updater` 在 Electron 主线程内阻塞调用 `spawnSync("pkexec", ...)` 的更新路径，改由独立 `systemd-run --user --scope` 中的脱离式 POSIX `/bin/sh` 更新助手接管安装与重启（Windows / macOS / AppImage 保持原路径不变）。
  - 点击「重启并更新」并确认活动任务后，旧 AutumnFlow 立即优雅退出（停止 Gateway/Agent、释放 `SingletonLock`、关闭窗口，避免主线程冻结触发桌面无响应检测或边运行边覆盖二进制）；独立助手等待旧 PID 退出后再弹 `pkexec` 安装已校验 SHA-512 的安装包（路径通过位置参数安全传递），随后无论安装成功或取消/失败均在干净用户作用域拉起应用（保持 `NoNewPrivs=0`），并将失败/取消原因回传至启动后的界面提示。

### Changed
- **流式渲染热路径深度性能优化**：
  - `useStreamdownPlugins` 在代码/公式插件已加载后跳过每帧（60–120 FPS）的全文字符串与回溯正则扫描，`hasMath` 增加快速字符守卫。
  - 新增增量 `O(delta)` 的 `createIncrementalOpenMermaidTail` 扫描器冻结前序已闭合行，并将 `StreamingMarkdownContext` 依赖收敛至 `[isVisuallyStreaming, hasOpenMermaid]`，避免流式 Mermaid 期间触发同消息内其他代码块重渲染。
  - `streamdownCodePlugin` 对未闭合流式代码块跳过每帧全串 `cacheKey` 拼接与 `prefixCache` 数组抖动，并新增 1-slot 复用缓存。
  - `projectLiveMessage` 为 `plan` / `images` / `usage` / `thoughtTiming` 补齐 `WeakMap` 结构共享缓存，纯文本流式 delta 期间彻底保持引用稳定，避免触发 `TodoList`、用量条与思考计时无效重渲染。

## [0.4.0] - 2026-12-31

### Added
- **全面接入独立版 `@yitom/genui-core@0.1.9` 与 `@yitom/genui-react@0.1.9`**：
  - 声明式生成式 UI 升级至独立包，原生支持 33 个内置组件、14 种交互式 SVG 图表（支持 `Chart.chartType` 表达式动态切换图型）、规格自动修复（`repairGenUiSpec`：`Grid.columns="auto"`、图型别名归一化、键名大小写纠偏）、`strictComputed` 除零/缺字段诊断提示、500 项严格数组上限校验，以及轻量级 `@yitom/genui-react/scope` 跨卡状态同步。
  - 在独立包之上无损保留 AutumnFlow 专属增强：`Heatmap` 矩阵热力图、BeUI `InlineSlider`、48 KiB `SvgVisual`（支持复制源码与导出 `.svg`）、方案对比卡 `Compare`、旧格式 `Chart`/`Tabs` 兼容桥、AutumnFlow 扩展数学公式（`**`、`===`、`??`、`Math.*`、`pct()`、`at()`、`pick()`）、宽画布 0ms 双向联动与 `patch_gen_ui` 旧卡自动折叠；首屏 JS 维持在预算内，净精简 937 行冗余手写渲染代码。
- **工作台交互与安全托管能力全面补齐**：
  - 新增本地加密**密钥与私钥保险箱（Secrets Vault）**，支持 AES-256-GCM 加密存储 API Key / 环境变量 / 私钥，并提供设置面板管理与运行期按需安全注入。
  - 新增**持久化权限规则引擎**（允许 / 询问 / 拒绝规则及工作区作用域控制），支持在设置中集中维护并自动命中审批策略。
  - 新增 **Git 变更 Diff 行级批注**，支持在变更文件任意行直接写评注并一键回传给智能体处理。
  - 新增全局 **`Ctrl+K` / `Cmd+K` 命令面板**，快速检索会话、项目、面板与高频操作。
  - 新增**独立 Git Worktree 会话**创建入口，支持在不污染主分支工作区的前提下并行开展多任务会话。
- **权限审批弹窗简化与最长 24 小时跨重启持久授权**：
  - 简化高危/工具权限审批弹窗交互，新增「24 小时持久授权（跨更新/重启保持）」选项；授权记录持久化落盘，应用更新重启或守护进程重启后仍保持有效，除非达到 24 小时上限、用户手动撤销或取消会话。

## [0.3.25] - 2026-12-31

### Added
- **按需外部 MCP 客户端支持 MCP `2026-07-28` 纯无状态协议与灵活协商配置**：
  - `LazyMcpManager` 对 Streamable HTTP（`type: "http"`）按需服务默认启用 `@modelcontextprotocol/client` v2 的 `versionNegotiation: { mode: "auto" }`，通过 `server/discover` 自动协商 `2026-07-28` 纯无状态协议（兼容禁用旧版 `initialize` 握手的 `legacy: "reject"` 服务端），并在旧版 2025 HTTP MCP 上无缝自动回退；`stdio` 服务首连保持单进程，遇到 `-32022` 拒绝旧版握手时自动以新版模式重试一次。
  - 在 `~/.autumnflow/resources/mcp.json` 的 `lazy: true` 配置项上新增可选 `protocolVersion`（`"auto"` / `"legacy"` / `"2026-07-28"`）与 `versionNegotiation`（含 `mode`、`pin`、`probe`）支持，且严格隔离于按需客户端侧，绝不向 ACP 上游 `mcpServers` 泄漏非标准字段。
  - `mcp_lazy_list` 输出与结构化返回新增实际协商到的 `protocolVersion` / `protocolEra`；`callTool` 完整透传 MCP 2.x `structuredContent`；按需连接缓存增加配置指纹对比，修改 `mcp.json` 后自动热重建连接。

### Fixed
- **修复按需 MCP 连接失败时的未捕获 Promise Rejection**：
  - 修复 `LazyMcpManager.ensureConnected` 使用 `void promise.finally(...)` 清理并发连接表时在连接异常路径派生未处理拒绝的问题。

## [0.3.24] - 2026-12-30

### Added
- **回答过程自动收拢与主屏精简展示**：
  - 回合流式输出期间保持实时单调展示中间播报，便于随时观察进展与插话；回合结算时按上游语义自动拆分——识别 Codex 显式 `messagePhase`（`commentary` / `final_answer`）以及其他运行时在非生成式工具调用之前产生的过渡段落，统一收拢进「工作记录 · 阶段推进记录 (已收拢)」，主回复区与「复制最终结论」只保留最终结论（含内联生成式卡片与纯文本多段答复绝不误收拢，中断/取消无结论时自动兜底保留正文）。
  - 会话导入与历史回放（`foldReplayedUpdatesToEntries`）同步接入同一分段收拢管线。

### Fixed
- **修复执行计划结束后仍持续旋转及 Codex 计划同步丢状态问题**：
  - 服务端计划解析器全面兼容 ACP `entries`、Codex `turn/plan/updated`（`plan[].step` 及驼峰 `inProgress` 状态）与 `update_plan` 工具输入，并忽略无数组的 `item/plan/delta` 文本分片防止覆盖清空已有清单，同时随当前进行中步骤自动推进阶段聚焦摘要。
  - 回合结算与宿主重启恢复新增 `finalizeSettledPlan`，将未完成仍处于 `in_progress` 的步骤如实冻结为 `paused`（`done` / `interrupted`，不误标为已完成）或 `cancelled`（`cancelled` / `error`）；`TodoList` 新增静态 `paused` 态与 `active` 开关（彻底消除历史/已暂停回合的无限旋转与扫光），并修复运行中已完成 100% 计划在回合结束时的自动折叠时机。
- **修复 macOS 平台浏览器快捷键单元测试**：
  - 修正内置浏览器 `before-input-event` 单元测试按运行平台发送对应主修饰键（macOS 为 `Cmd`、Linux/Windows 为 `Ctrl`），补齐 macOS 快捷键单测覆盖，恢复三端完整发版构建。

## [0.3.23] - 2026-12-30

### Added
- **内置浏览器操作体验与认证弹窗全面升级**：
  - 支持真正的沙箱 `window.open` 子弹窗（识别 `new-window`、`about:blank` 脚本弹窗及尺寸特性，完整保留 `window.opener` 与 `postMessage` 通道，支持嵌套弹窗与父标签关闭自动回收）；清理内置浏览器会话及子弹窗的标准 Chromium `User-Agent` 与 `Accept-Language`，配置 `storage-access` / 剪贴板 / 全屏等安全权限；`browser_request_human` 交给人手接管时自动卸载已挂载的 CDP 调试器，并在接管横幅新增一键「独立窗口」按钮。
  - 新增网页获焦后的完整快捷键体系（通过 `before-input-event` 统一接管 `Ctrl/Cmd+L`、`Ctrl/Cmd+F`、`Ctrl/Cmd+T/W`、`Ctrl/Cmd+R`/`F5`、`Ctrl/Cmd+Shift+R` 忽略缓存硬刷新、`Alt+←/→`、`Ctrl/Cmd+=/-/0` 缩放），标签栏支持中键关闭与双击空白新建。
  - 工具栏新增一键「发截图给对话」（复用原生 `capturePage()` 零 CDP 副作用）与「点选页面元素发给对话」（悬停高亮 DOM 盒模型并提取唯一选择器、尺寸、文本、属性与计算样式）、清理当前站点 Cookie/缓存、刷新按钮 `Shift+点击` 硬刷新，以及 `will-download` 底部紧凑下载管理条（进度、打开文件、目录定位、复制路径发给对话）。
  - 日志抽屉顶部新增内置浏览器代理状态显示与一键切换「跟随系统代理 ↔ 直连」，「网络」页签支持点击任意请求展开查看响应体并一键发给对话。
- **Browser MCP 深度自动化与前后端联调能力补齐**：
  - 新增 `browser_dialog` 与 `Page.javascriptDialogOpening` 防死锁接管（自动捕获 `alert`/`confirm`/`prompt`/`beforeunload` 并在 UI 弹出操作条）、`browser_drag` 平滑拖拽与 `browser_press` 修饰组合键（支持 `Control+a`、`Meta+k`、`Shift+Tab` 等及 Blink 编辑命令与无焦点模拟保护）；`browser_navigate` 补齐 `hard_reload`。
  - 新增只读工具 `browser_network_body` 按需读取 Fetch/XHR 响应体（自动截断与二进制摘要）；`browser_wait_for` 新增 `urlIncludes` 与 `networkIdle` / `idleMs` 条件；`browser_snapshot` 自动发现并列出子 `Frames`，`snapshot` / `click` / `hover` / `type` / `select` / `eval` 全面支持 `frame` 参数穿透操作子 `iframe`。

## [0.3.22] - 2026-12-29

### Added
- **内置浏览器无刷新视口切换、真实移动模拟与 MCP 交互拓展**：
  - 新增 `browser_viewport` MCP 工具，支持在不刷新页面、保留当前表单与页面状态的前提下切换 `desktop / tablet (768px) / mobile (390px)`、自定义宽高（`320–1920 × 320–1600`）及开关移动设备模拟（`deviceEmulation`）；`browser_open` 同步支持 `deviceEmulation`。
  - 停靠面板窄于目标宽度（如 `766px` / `600px` 面板预览 `768px` 平板）时自动按向下取整的原生页面缩放适配并在导航后保持，确保 CSS 响应式断点准确命中；开启移动设备模拟后生效移动 `User-Agent`、CDP Touch 事件（`pointer: coarse`、`maxTouchPoints: 5`）与标准设备屏高（`390×844` / `768×1024`），独立弹出窗口切回桌面预设时自动恢复原桌面尺寸，工具栏同步展示移动模拟开关与逻辑视口/缩放比例徽标。
  - 新增 `browser_select`（按 `value` / `label` / `index` 操作原生 `<select>` 并派发 React/Vue 兼容的 `input`/`change` 事件）与 `browser_upload`（向 `<input type="file">` 设置一个或多个本地文件，支持工作区相对路径与类型/多选校验）；增强 `browser_console` 捕获 `Network.requestWillBeSent` 真实 HTTP 方法与失败 URL，并支持按需返回近期网络请求摘要（`includeNetworkRequests` + `networkFilter: "api" | "all"`），日志抽屉「网络」页签同步展示请求方法、状态码与耗时。
### Fixed
- **修复内置浏览器滚动后顶部黑块遮挡、鼠标悬停错位与 `1280×800` 视口锁死**：
  - 可见标签页的非全页截图优先使用 Electron 原生 `webContents.capturePage()` 避开 CDP 模拟路径，并为 CDP `Page.captureScreenshot` 增加 `15s` 超时与 `debugger.detach()` 中止保护；隐藏态或全页截图与面板挂载并发结束后自动触发跨帧 `1px` `setBounds` 轻推与 `invalidate()`，彻底消除 Chromium `PageHandler` 将渲染视口覆写回旧尺寸及 Wayland 合成表面滚动失步的问题。
  - 新建标签页优先继承当前停靠面板实际尺寸（仅无挂载面板时回退 `1280×800`），补齐 `BrowserPane` 同级分栏 `ResizeObserver` / `visualViewport.scroll` 监听以及主窗口 `maximize` / `unmaximize` 时的浏览器视图联动重绘。

## [0.3.21] - 2026-12-29

### Added
- **排队消息完整多模态编辑与持久化**：
  - 扩展 Chord `ConversationView.changeQueue(action: "edit")` 契约与 Durable SQLite `InboxDoc` 更新逻辑，支持在行内编辑排队消息时直接 `Ctrl+V` 粘贴截图/图片、拖拽或选择本地图片/文件、逐个移除附件，并允许保存纯图片/附件消息（无需强制非空文字）；所有编辑结果实时落盘 SQLite，应用退出重启后与队列顺序和暂停状态一并完整保留。
  - 抽离共享多模态附件管线 `src/lib/composer-attachments.ts`，主输入框与排队编辑器共用剪贴板双路图片提取（`files` + `items`）、1600px 自动压缩、能力校验与 blob URL 清理。
### Fixed
- **修复排队消息与重启恢复后的图片缩略图丢失**：`inboxItemsToQueuedPrompts` 改为直接从 `block.data` 还原 `data:` 缩略图，避免服务端 `dedupUserImages` 去重清空 `item.images` 后排队项和撤回草稿看不到图片预览。
### Changed
- **Release 流水线 macOS 改为尽力构建**：`.github/workflows/release.yml` 对 `Package macOS` 启用 `continue-on-error: true`，避免 GitHub macOS runner 排队池调度超时阻塞或标红 Linux/Windows 正式发版。

## [0.3.20] - 2026-12-29

### Fixed
- **修复长对话切换会话后点击右侧目录索引条偏移回跳的问题**：
  - 移除对话消息气泡上的 `content-visibility: auto` 占位塌陷（`AcpAssistantProvider` 已按分页与 `React.memo` 隔离挂载），彻底消除切会话贴底后首次点击底部索引条时上方历史气泡途中撑开导致跳到前几轮回复的问题。
  - 加固 `MessageScroller.scrollToMessage`：点击索引条先暂停贴底再跳转，跳转期间通过短时 `ResizeObserver` + `scrollend` 自动校准异步图表/图片撑高偏移（用户一动滚轮/触摸/点击/方向键立即取消），切会话立即释放旧跳转锁并同步新会话激活条；长对话（>24 轮）右侧刻度自适应压缩与轨内滚动防裁切，同时清理切会话后的残留预览悬浮卡。
- **统一站内跳转与「跳到最新」状态源、修复输入框异步状态竞态**：
  - 「插话回执 → 查看原消息」与 Markdown 页内 `#标题` 锚点跳转起跳前统一派发 `af:pause-stick-to-bottom` 暂停贴底，流式输出期间不再被拉回底部；「跳到最新」按钮改由 `useStickToBottom` 的 `data-stick-away` 单一事实源控制，移除多余的 `ThreadPrimitive.ScrollToBottom` 双状态耦合。
  - 修复 `AcpComposer` 中代码片段插入、内置浏览器「发给对话」与拖拽事件的 `composerText` 过期闭包（不再覆盖用户已键入草稿），并为 `@` 引用、拖入文件与图片压缩锁定发起时的会话 `targetKey`，防止异步读取期间切会话导致附件或草稿串写；切会话自动收拢输入框浮层与提示条，并补齐本机目录菜单的 `Escape` 关闭。

## [0.3.19] - 2026-12-28

### Changed
- **GenUI 启发式提示词与 MCP Schema 对等可见性升级**：
  - 将 `CLIENT_GENERATIVE_UI_HINT`、`STUDIO_MCP_INSTRUCTIONS`、`studio-tools` 及内置 `generative-ui` 技能全面改写为「形式服从内容结构」的启发式引导，移除单一 `Slider + Metric` 示例锚定与流程图惯性，保持开放性与自由组合空间；同步补齐内置浏览器 `browser_hover` / `browser_wait_for` 指引。
  - `present_gen_ui` 的 `spec` schema 放宽为 `object | array | string` 并内联五大原语族（对比/表格、图表/热力图、分层导览、信息/视觉、0ms 本地交互控件）紧凑速查表，让模型在 `tools/list` 即可直观看到全部 34 种声明式 GenUI 原语。
### Added
- **GenUI 顶层数组与无显式 `root` 流式简写支持**：
  - `normalizeGenUiSpec` 新增支持顶层组件数组 `[ { type, ... }, ... ]` 及 `{ title, state?, spec: [...] }` 外层数组写法并自动包入 `Stack`。
  - `parseGenUiStream` 支持顶层 JSON 数组流，且在无显式 `root` 的多行 JSONL 中自动收敛或包裹同级顶层元素，不再静默丢弃第 2..N 个组件。

## [0.3.18] - 2026-12-26

### Added
- **按需外部 MCP Hub（`lazy: true` + Code Mode 折叠 + 5 分钟空闲回收）**：
  - `mcp.json` 新增 `lazy: true` / `onDemand: true` 标记，按需外部 MCP 不再随会话启动注入给 Codex/Claude，平时零进程零内存占用；通过内置 `studio-ui` 暴露 `mcp_lazy_list` 与 `mcp_lazy_call`（开启 Code Mode 时自动折叠进 `search_tools` / `execute_code`），跨所有会话共享单一子进程实例并在空闲 5 分钟后自动回收（可通过 `AUTUMNFLOW_LAZY_MCP_IDLE_TTL_MS` 调整）。
### Fixed
- **Linux 子进程独立 systemd scope 隔离（防 `systemd-oomd` 连坐主界面）**：
  - Linux 桌面环境下，通过 `systemd-run --user --scope` 自动将 Agent（Codex / Claude / OpenCode / Pi）、ACP 终端、网关终端及按需 stdio MCP 子进程隔离到独立的瞬态 systemd scope cgroup，避免重型编译/链接（如 `cargo` / `ld.lld`）触发 `systemd-oomd` 时连锅端杀掉主 Electron UI；同时将 ≤ 16 GiB 内存主机的自适应默认 `CARGO_BUILD_JOBS` 收紧为 `2`。

## [0.3.17] - 2026-12-26

### Added
- **外部 MCP 冷启动有界就绪等待**：在支持会话级实时 MCP 状态探测的运行时（`codex-native` / `claude-sdk`）上，`ManagedAgentRuntime.openSession()` 会在注入全局/项目/会话级外部 MCP 后轮询等待其离开 `starting`/`pending`/`connecting`/`initializing` 并完成注册（默认上限 5 秒，可通过 `AUTUMNFLOW_MCP_READY_TIMEOUT_MS` 调整或置 `0` 关闭），超时仅记录告警不阻塞对话，纯内置 `studio-ui` 会话零额外开销，消除冷启动首轮工具目录尚未收敛的竞态。
- **内置浏览器高频交互与 Agent 动作补齐**：
  - 为 `WebContentsView` 注册原生右键菜单（导航、剪贴板、新标签打开/复制链接、系统浏览器打开、检查元素与开关 DevTools）；工具栏新增 DevTools 开关、页面独立缩放（50%–200%）、页内查找条（`Ctrl/Cmd+F`）、加载中停止按钮、一键复制网址、系统浏览器打开及空状态最近访问地址快捷入口。
  - 控制台抽屉新增「全部 / 错误 / 警告 / 网络」级别筛选与「发给对话」按钮，一键将页面报错注入当前 Agent 输入框排查。
  - Studio MCP 浏览器工具新增 `browser_hover`（悬停触发悬浮菜单/Tooltip）与 `browser_wait_for`（等待文本/选择器出现或隐藏）。
### Fixed
- **内置浏览器 Linux Wayland 防空白、弹窗遮挡与缩放对齐**：
  - `DesktopBrowserManager` 在首次挂载、显隐切换、`did-finish-load` 及 GPU 重启/系统唤醒重绘时执行跨帧异步重绘与 `invalidate()`，缓解 Linux Wayland/Ozone 下 `WebContentsView` 首帧或重显空白；同步按主窗口 `webContents.getZoomFactor()` 换算停靠视口坐标，修正窗口缩放后的视图错位。
  - 新增统一的浏览器遮挡引用计数（`useBrowserOcclusion`），覆盖所有 shadcn `Dialog`、全屏模态框、图片/Mermaid 灯箱、展开态 Artifact 与浮动终端，彻底避免原生 Chromium 穿透盖住浮层；监听 `did-fail-load` 与 `render-process-gone`，提供可见报错横幅与崩溃恢复页。
  - 同步优化邻近预览体验：HTML 文件预览跳内置浏览器时自动将新标签绑定至当前会话；图片/SVG 预览支持 `Ctrl/Cmd+滚轮` 缩放、放大后拖拽平移与双击切换适应/100%。

## [0.3.16] - 2026-12-25

### Fixed
- **流式回答期气泡一键复制**：移除助手操作栏的 `hideWhenRunning` 并将复制按钮独立于 `ActionBarPrimitive.Copy`，Agent 回答期间即可一键复制当前已生成正文，且不再误隐藏同会话历史助手气泡的复制入口；同时仅在运行期隐藏重新生成、分支与回溯等改写类操作。
### Changed
- **全链路资源管理与体积治理**：
  - **统一单实例 Shiki 高亮引擎**：以共享的 `shiki/core` + JS 正则引擎与有界增量缓存替代 `@streamdown/code` 全量 Shiki/WASM，`dist/` 静态产物体积从 25MB 降至 16MB（-36%），消除重复高亮器与多份语法包。
  - **后端空闲资源与磁盘溢写自动回收**：`RuntimeManager` 新增空闲远端会话 LRU/TTL 自动关闭（默认单运行时最多保留 4 个活跃会话、空闲 20 分钟关闭）及空闲 Agent 子进程自动断开（默认 15 分钟），同时保护活跃轮次、待确认交互与运行中后台任务；`AutumnFlowDurableKernel` 接入启动与定期 `ToolOutputSpool.prune()` 清理过期日志。
  - **内置原生浏览器按需 CDP 与标签生命周期治理**：用户打开标签默认零 CDP 调试域，Agent 打开仅挂轻量 `Runtime` + `Network` 并按命令懒启 `DOM` / `Accessibility` / `Page`；新增默认 8 标签上限、15 分钟空闲隐藏标签自动销毁、删除会话联动关闭关联标签，并降低控制台轮询频率。
  - **后台终端与工作区监听收敛**：跨会话隐藏终端挂载限制为最近 3 个（配合服务端 3 分钟 PTY 宽限期续接/回收）并将 xterm `scrollback` 调整为 `2500`；`chokidar` 工作区监听改为按目录引用计数共享，降低 `awaitWriteFinish` 轮询频率与递归深度。
  - **自适应构建保护与前端休眠**：在 ≤ 24 GiB 内存的多核主机上（且未显式配置 `CARGO_BUILD_JOBS` / `~/.cargo/config.toml` 时）自动注入安全 `CARGO_BUILD_JOBS` 并将 Agent/终端子进程降至 `PRIORITY_BELOW_NORMAL`，避免 Rust 等重型编译把桌面顶进 Swap；非最新已结束助手气泡启用 `content-visibility: auto`，后台隐藏窗口暂停前端高频计时器重绘。

## [0.3.15] - 2026-12-25

### Added
- **按智能体独立持久化配置闭环（Durable SQLite + Chord 实时同步）**：
  - 新增服务端会话级 `af.agent_prefs` Durable 文档并接入 `StudioCatalog` 实时契约同步，按智能体独立持久化模型族与思考档位（如 `Gemini Neon + Extra`）、通用 `configOptions`、原生模式与「全自动 / 只读自动 / 人工审批」宿主审批策略，启动时自动迁移历史 `localStorage` 偏好。
  - 草稿页修改即时写入服务端并展示已记住的默认模型/思考档位；新建会话、导入会话、派生子会话及重启/重连（包含升级前已有旧会话）均自动校验并回放对应配置，避免回落至默认 `High` 或 `ask`。
- **Antigravity 方言完整适配与通用 ACP 进展/审查体验升级**：
  - 新增 `antigravity-dialect` 增强适配器：将 Antigravity 大写参数（`Path` / `TargetFile` / `StartLine` / `toolSummary` / `Target`+`Replacement` / `Edits` / `ReplacementChunks` / `Content`）归一化为标准 ACP `locations`、`kind` 与结构化 `diff` 块，并提升 `task_boundary`、计划产物（`implementation_plan.md` / `RequestFeedback`）及 `update_focus` / `update_steps` 语义事件。
  - 内置 `studio-ui` 新增 `report_focus` 与 `report_steps` MCP 工具，直接经会话凭据写入 Durable `LiveTurnDoc`，让全部 ACP 智能体均可驱动单行实时阶段摘要与顶部步骤清单；工具流存在焦点摘要或步骤清单时默认安静收拢为单行摘要与计时。
  - 气泡级代码改动审查条（`TurnDiffViewer`）移至助手回复正文底部、操作栏正上方，默认单行折叠显示 `N 个文件已修改 +A −D > [审查]`（Myers `diffLines` 精确统计增删行、消除 `+0 −0` 误导显示并清零硬编码色值），点击展开逐文件内联 Diff；全仓库未提交文件数收拢到顶栏「变更」按钮轻量角标（`GET /api/universal/git/numstat`）。
  - 完善 MCP 诊断、重载、配置规范化与项目级 `.agents/mcp_config.json` 扫描，修复 `CapabilityPanel` 窄弹窗裁切、多行 YAML 技能描述解析与 `fsWatch` 4xx 报错去重止损。

### Fixed
- 修复 `@beui/todo-list` 不定态进行中步骤圆环因单值 `rotate: 360` 静止不转的问题，升级为 GPU 持续旋转与微光提示；同步修复连续 `update_steps` / `report_steps` 推进步骤时下方工具栏 `focusSummary` 停留在第一步未跟随更新的问题。

## [0.3.14] - 2026-12-24

### Added
- **统一桌面与 Web 系统通知体系（全覆盖阻塞交互、多会话后台与托盘常驻）**：
  - 权限审批卡、高危运维二次确认（`opsRisk.level === "high"` 自动提升 `critical` 优先级）、多选/单选提问选项卡、Elicitation 表单/URL 验证、执行计划待批准（`planProposed`）、内置浏览器人工接管（`browser_request_human`）、后台终端/子智能体任务以及智能体登录过期（`awaiting_auth`）全部接入系统通知；点击通知自动拉起主窗口并精准跳转到对应会话、浏览器标签或认证面板。
  - 全局监听 `ConversationCatalog` 中所有后台会话的状态跃迁：即使前台正在查看其他会话，后台会话弹出待确认或完成/失败/中断也可按策略推送系统通知；关窗缩进系统托盘常驻期间，若后台新增待确认审批或浏览器人工接管，主进程直接发 `critical` 系统通知并刷新托盘提示与角标。
  - 新增系统级持久注意提醒：`app.setBadgeCount` 未处理待确认计数角标、Windows/Linux 任务栏高亮闪烁（`flashFrame`）、macOS Dock 弹跳（`dock.bounce`）、Web 标签页标题计数与 Web `Notification` API 回退，窗口聚焦或待确认清零后自动清除。
  - 设置面板新增「通知」选项卡：提供总开关、5 类事件分类开关、前台查看其他会话时提醒后台会话开关、任务栏闪烁与角标开关、静音开关、Web 通知权限授权入口及「发送测试通知」按钮。

## [0.3.13] - 2026-12-24

### Fixed
- 恢复长会话时先显示最近的消息，按书签直接读取上次阅读的段落。向上或向下滚到历史页边缘时按需翻页，可随时跳到最新消息。主动滚动或选择「留在最新」可停止自动定位。
- 文件树在展开目录时按需读取，每次列目录只检查一次忽略规则，根目录的 `.gitignore` 变化时自动刷新已展开目录。切换工作区后忽略旧目录的迟到响应。工作区搜索明确指定当前目录，避免等待标准输入直至超时。
- Git「拉取」显示不可用原因及未跟踪文件数，支持直接查看变更。网关在 Git 隐藏未跟踪文件时仍会检查这些文件。

## [0.3.12] - 2026-12-23

### Fixed
- **彻底修复等待首 token 阶段切换会话回来从顶部往下滚动的问题**：
  - `AssistantChatView` 等待 `useExternalStoreRuntime` 将目标会话消息真正提交到 `assistant-ui` 后再执行 `restoreTo`，避免对离开会话的旧 DOM 提前消耗落位窗口；空闲历史会话与沉默思考期（`awaitingFirstToken`）关闭弹簧跟随以同步瞬间落底，进入增量输出后再平滑切回二阶自适应弹簧。
  - `useStickToBottom` 切换会话与恢复时立即重置全局流式节拍并将 `restoreSettleUntilMs` 升级为滑动静默落位窗口（`600 ms` 起始、非流式水合波次 `+400 ms` 续期、硬上限 `2500 ms`）；消息根节点入场改用零位移纯淡入（`animate-message-fade-in`）并在离开会话时标记已展示消息，消除阅读锚点 `translateY` 垂直漂移。
- **内置原生浏览器按会话与工作区隔离，并修复切换会话后视口黑屏/丢状态**：
  - Studio MCP `browser_*` 工具从会话加密凭据自动注入 `conversationId` 与 `cwd`；`DesktopBrowserManager` 为每个标签页记录所属会话/工作区并隔离操作范围，后台会话调用 `browser_open` / `snapshot` / `eval` / `tabs` 不再抢占当前活跃窗口或其他会话的停靠浏览器视图。
  - 工作台按目标工作区桶与会话映射路由浏览器标签页（后台工作区落入原工作区桶、同工作区后台会话在切入时自动展开）；`BrowserPane` 默认按当前会话过滤标签页并提供「其他会话 (N)」按需查看。
  - 引入按窗口维护的 `dockedPanes` + 挂载实例令牌 `ownerId` 拦截旧视图卸载时的迟到隐藏竞态；隐藏停靠 `WebContentsView` 时保留挂载与非零尺寸（后台 CDP 持续可用），由隐藏切回显示且尺寸未变时执行 `1 px` 合成层轻推与 `webContents.invalidate()` 强制重绘，解决 Linux 桌面端切回黑屏问题，并补齐侧栏/文件树/焦点变化时的视口边界同步。

## [0.3.11] - 2026-12-23

### Fixed
- **历史 `present_gen_ui` 截断 SVG 自动恢复与长标题滑块优化**：`toolkit.tsx` 渲染历史持久化消息时，若检测到旧版 `rawOutput.structuredContent` 中的 SVG 被截断，自动回溯同条工具调用完整的 `rawInput` 还原完整矢量图；同时优化长中文标题的 `Slider` 标签排版，避免挤压滑块轨道与数值读数。
### Changed
- **首屏 JS 体积再降 69 KB gzip（`981 KB → 912 KB`，距 1 MB 门禁余量扩至 87.6 KB）**：
  - `InteractionPanel` 改为仅在存在待审批/待填写交互时按需 `React.lazy` 挂载，将 `@agentclientprotocol/sdk`、`zod` v4 与交互卡片全部移出首屏。
  - 拆分零依赖 `turn-edits-summary.ts` 与 `generative-placeholders.ts`，并将 `AcpGenerativeToolCard` 与全部生成式卡片组件按需懒加载，将 `diff`、`json5` 与卡片渲染代码全部移出首屏。
- **核心架构模块拆分与 UI 语义 Token 白名单收紧**：
  - 完成 11 个核心巨型单文件（`server/runtime/manager.ts`、`server/durable/kernel.ts`、`server/durable/projector.ts`、`server/universal/mcp-ui-server.ts`、`desktop/main.ts`、`AssistantChatView.tsx`、`EditorialDiagramCard.tsx`、`ObservabilityDashboard.tsx`、`TerminalDrawer.tsx`、`gen-ui-catalog.tsx`、`toolkit.tsx`）的职责模块化拆分，全仓对外接口与 849 项测试 100% 兼容。
  - 清理 7 个历史组件的硬编码字面色值为语义 Token，并将 `scripts/audit-ui.ts` 白名单配额由 `281` 收紧至 `52`（`-81.5%`）。

## [0.3.10] - 2026-12-22

### Added
- **声明式 GenUI 升级至 34 种内置组件与原生桌面交互质感**：
  - 新增原生 **`Heatmap`** 矩阵热力图组件：支持二维矩阵或一维数组+列数、正负双色发散（`diverging`）与单色渐变（`sequential`）色阶、全语义主题色自适应及单元格悬浮坐标/数值即时读数，大幅降低科学/算法矩阵可视化 Token 消耗并适配明暗双主题。
  - 表达式引擎新增 `at(arr, idx)` 与 `pick(idx, ...)` 查表函数，放宽表达式嵌套深度至 64、Token 上限至 1024；同步更新 `generative-ui` 技能与 `present_gen_ui` 工具引导（推荐 `Heatmap`、数组/函数查表与 SVG 语义色）。
  - `Slider` 升级为 BeUI `InlineSlider`、`Select` 升级为 BeUI `Select`（彻底消除暗色模式下系统原生白底下拉框）、`Chart` 折线/面积图新增悬浮十字线与语义 Tooltip、`Math` 升级为按需懒加载 KaTeX 渲染、`Compare` 补齐 `metrics` 展示、`Stack`/`Grid` 兼容数字 `gap`。
  - `SvgVisual` 新增一键**复制 SVG** 与**导出 `.svg`** 按钮；宽画布展开与正文内联卡片实现 **0ms 双向状态同步**；`patch_gen_ui` 增量更新后自动将旧快照折叠为单行「已由下方增量更新替换」（可点击展开查看旧版）。

### Fixed
- **彻底修复 `SvgVisual` 大图被静默截断导致的「SVG XML 语法解析失败」**：解除 `shared/gen-ui.ts` 对 `SvgVisual`（放行至统一 48 KiB 上限，节点上限提至 800）与 `CodeBlock`/`Diagram`（24 KiB）的 8000 字符通用文本硬截断，补充 SVG 表达式插值 XML 自动转义与裸 `&` 规范化，并在父组件重渲染时稳定保活用户交互状态。
- **修复点击右侧消息目录条（或锚点/插话跳转）时顶部工具栏被滚出可视区的问题**：将 `MessageScroller`、`AcpMarkdown` 与 `SteerReceipts` 的跳转逻辑由会穿透祖先容器的 `scrollIntoView()` 改为严格限定在消息视口内的 `scrollTo()`，并将 `App.tsx` 外层工作台容器切换为禁止程序滚动的 `overflow-clip`。

## [0.3.9] - 2026-12-22

### Changed
- **大幅优化文件树稳定性、Git 状态扫描与大仓文件监听性能**：
  - 将 `FileTreePanel` 的行渲染器抽离为稳定顶层组件 `FileTreeRow`（通过 `FileTreeRowContext` 读取 `git` 与 `activeId`），彻底根治 Git 状态更新或切换标签页导致整棵文件树卸载重挂与树枝动画闪烁的问题；同时为目录列表刷新（`replaceChildren` / `mergeLoaded`）和 Git 状态映射补充结构相等短路，无变化时零重渲染。
  - `/api/universal/git/status` 新增 `--no-optional-locks` 与同仓库 single-flight 并发合并；文件树徽标改用轻量 `mode=tree`（`-unormal` + `800 ms` 缓存，Git 写操作自动失效），跳过已标记 `M` 文件的重复变更刷新并在页面不可见时暂停轮询，显著降低大型 monorepo 的扫描开销。
  - `/api/universal/fs/watch` 屏蔽高频瞬态/数据库噪音文件（`*.db-wal` / `*.sqlite-wal` / `*.shm` / `*.swp` / `*.tmp` 等）及 `.opencode` / `.zig-cache` / `.bun` / `.svelte-kit` 等构建缓存目录，并新增带缓存的嵌套子目录 `.gitignore` 过滤。
- **全面消除长会话滚动回流、`@` 文件补全阻塞与前后端空转轮询**：
  - 优化 `MessageScroller`：移除滑过消息时的反复监听解绑，右侧预览轨高亮改为 `120 ms` 节流 + 缓存消息列表 + `O(log N)` 二分查找，并按脏节点增量缓存预览摘要（已达 120 字上限的流式助手回复跳过重复全量读取 `textContent`），大幅降低长会话流式滚动的主线程回流。
  - `/api/universal/workspace/files`（`@` 文件补全）改为异步 `fs.promises.readdir` 索引 + `15 s` 内存缓存与并发合并，仅对最终命中条目并行 `stat`，不再同步扫盘阻塞单进程网关。
  - 将 `ThinkingStateCapsule` 的计时数字隔离为独立叶子组件 `ElapsedCapsuleTimer`，避免带动外层 shimmer 与 `Loader` 每秒 10 次重渲染；`Sidebar` 包裹 `React.memo` 并解耦常规切会话与项目树全量重建；`BrowserPane` Console 轮询增加页面隐藏暂停与内容相等短路；Chord `mcpHealth` 改为 `StatelessMcpHealth` 纯事件驱动推送，移除常驻 3 秒定时轮询。

## [0.3.8] - 2026-12-22

### Added
- **工作台 2GB 大文件流式/分块引擎与 100MB+ HTML 毫秒级流畅预览**：解除 `2MB` 打开拦截，文件查看上限提升至 **2GB**（服务端恒定低内存）：
  - 新增本机回环只读挂载（`POST /fs/mount` + `GET /fs/preview/:token/*`，支持完整 HTTP `206 Partial Content` Range 流式输出）与 HTML 分段切片引擎（`GET /fs/preview-slice/:token/*`）：超过 `8MB` 的超大 HTML（如 100MB 聊天导出记录）默认按 `256KB` 块级标签对齐分段渲染，保留原始 `<head>` 样式与相对图片/头像/音视频资源，毫秒首屏且 60fps 流畅滚动，并支持一键切回「完整原生」「2GB 分块源码」「内置浏览器」或「系统打开」。
  - 新增懒加载大文件查看器 `LargeFileViewer`（`GET /fs/chunk` UTF-8/换行对齐分块 + `GET /fs/search-file` 2GB 磁盘流式全文检索）：支持 JSONL/NDJSON 结构化记录卡片、Markdown 分段阅读、CSV/TSV 分段表格、JSON/TXT/日志/代码分块浏览与字节进度条瞬间定位。
  - 新增流式 `<video>` / `<audio>` 播放器与超大 PDF/图片 Range 挂载预览。
- **项目级 `.agents/` & `.agent/`（及 `.mcp.json`）原生扩展体系（MCP 原生注入 / Skills / 插件 / 斜杠命令 / 规则）**：
  - **项目级 MCP 原生注入与 SHA-256 信任门禁**：自动发现 `.agents/mcp.json`、`.agent/mcp.json`、`.mcp.json` 以及插件内 `mcp.json`，同时兼容主流对象映射与 ACP 数组两种配置格式（自动展开 `${workspaceFolder}` / `${pluginDir}` / `${env:VAR}`、转换为严格 ACP `McpServer` 结构、保护 `studio-ui` 不被覆盖，并在 UI 快照中脱敏 `env`/`headers` 密钥值）；默认拒绝执行未信任仓库的项目 MCP，用户在「MCP、技能与项目级扩展」面板确认信任后（按配置 SHA-256 指纹绑定，配置变更自动失效重审），会原生注入所有 ACP 智能体会话并自动让空闲会话在下一轮透明重连生效；同时补齐会话级 `mcpServers` 的原生透传。
  - **项目级技能 / 插件 / 斜杠命令 / 规则**：自动发现 `.agents/skills/*/SKILL.md`、`.agents/plugins/<name>/`（支持 `plugin.json` + 打包 MCP / 技能 / 命令 / 规则一键启停）、`.agents/commands/*.md`（自动并入输入框 `/` 补全菜单并支持 `$ARGUMENTS` / `{{args}}` 展开）与 `.agents/rules/*.md`（首次对话自动注入），并同步聚合进内置 `studio-ui` 的 `list_studio_skills` / `get_studio_skill` 工具。
### Changed
- **全面升级 Hono v5（`5.0.4`）与 MCP SDK `2.6.0`**：升级 `hono` 至 `5.0.4`、`@hono/node-server` 至 `2.1.13`、`@modelcontextprotocol/server` & `client` 至 `2.6.0`；通过内联轻量 Node 适配层（`mcp-node-adapter.ts`）移除冗余依赖 `@modelcontextprotocol/node`，消除 Hono v4/v5 双版本共存并规范通配代理路由写法。
### Fixed
- **修复打开文件/切换面板时聊天框明显向下滑动的问题**：在 `useStickToBottom` 中区分「布局宽度/视口尺寸重排」与「流式新文本增高」——当打开编辑器标签页、侧栏或拖拽分栏导致聊天列变窄、文本重新折行增高时，贴底状态直接同步瞬时落位（含 250ms 重排防抖窗口），不再触发流式弹簧向下缓动动画。
- **修复文件树监听吞掉新建隐藏/缓存目录事件的问题**：调整 `/api/universal/fs/watch` 的忽略边界，对 `.ruff_cache`、`.venv`、`.cache`、`dist`、`node_modules` 等缓存/构建目录及 `.gitignore` 目录仅跳过**内部后代递归监听**，不再吞掉目录/条目本身的创建与删除事件，Agent 新建的隐藏目录或忽略目录可实时出现在文件树中；同时 `FileTreePanel` 仅在结构变更事件时刷新目录列表，减少普通保存时的多余目录重读。

## [0.3.7] - 2026-12-21

### Added
- **6 套双明暗内置主题、自定义配色工作台与自定义背景照片（壁纸）**：内置「秋水默认 / 砚墨书斋 / 苍苔松影 / 沧海靛蓝 / 樱岚晚霞 / 霓虹紫晶」6 套主题，每套均独立区分浅色与深色两版并自动兼容深色 / 纯黑 OLED / 暗灰 / 浅色 4 档亮度与 WCAG AA+ 对比度；新增「设置 → 外观与主题」工作台与标题栏快捷主题浮层，支持自定义主强调色、可选背景基调色与背景氛围浓度（可命名保存多套个人配色方案），以及本地照片上传/拖拽（IndexedDB 持久化 + 超大图自动压缩）与照片透明度、背景模糊度、面板与卡片不透明度、全窗口/仅对话范围和铺满方式实时调节。
### Changed
- **中文视觉权重流式吐字标定与回合结束 90 ms 柔和排空**：将 `AdaptiveDripEngine` 的速率与缓冲窗口从字节口径升级为视觉权重口径（中日韩 `2.5`、ASCII `1.0`），分离 React 状态同步 `ingest()` 与 vsync `rAF` 逐帧推进 `step()`，保留 ~80–220 ms 自适应平滑缓冲；流式回合结束若仍有未吐完的尾段，改为 90 ms 线性柔顺排空（`Draining`），排空期间保持 `parseIncompleteMarkdown` 保护不闪语法碎片。
- **二阶临界阻尼自适应弹性跟随滚动与贴底防误闪**：重写底部跟随物理层（`stepFollowSpring`），采用解析闭式二阶临界阻尼弹簧（`bounce = 0`，60Hz–240Hz 刷新率严格一致）并跨连续换行继承速度动量；实时联动吐字速率与缓冲积压动态调节滚速与软速度上限（慢吐字轻柔 ~420 px/s、快吐字/高积压自动提速至 ~920 px/s，超出 `0.85` 屏高大块爆发自动弹性抬升上限防掉队）；通过零重渲染 `data-stick-pinned` 门控在自动贴底跟随期间隐藏「跳到最新」按钮，消除追底闪烁；并在点击控件或焦点进入预览 iframe 时立即冻结缓动防止吞点击。
- **升级 `@yitom/acp-client` 至 `0.4.11`**：支持托管运行时会话级权限模式切换接口（同时保持默认 `manual` 以确保宿主 `InteractionBroker` 安全红线不绕过）、区分 Codex 仅会话回溯与 Claude 含文件回溯的语义化 `sessionControls`，以及基于 `needsRecovery` 的 Studio MCP 断连自动重新发现与恢复。
### Fixed
- **修复重新打开已贴底历史会话时从顶部动画滚到底部的问题**：为会话切换/重开的 `restoreTo(null)` 增加 600 ms 瞬时落位窗口（`DEFAULT_RESTORE_SETTLE_WINDOW_MS`），确保懒加载 Shiki 代码块、公式与表格水合期间直接同步停在底部，不触发从顶到底的滚动动画；用户手动上滑立即退出窗口。
- **彻底隔离开发版与生产版桌面端数据目录**：`dev:desktop` 默认写入独立的 `~/.autumnflow-dev` 数据目录并支持按需覆盖，避免与本机已安装生产版争抢 `autumnflow.sqlite` 或端口。

## [0.3.6] - 2026-12-21

### Added
- **多账号隔离与宿主托管结构化登录体系（Antigravity / Codex / OpenCode）**：新增 `ManagedAccountsStore` 与 `HostSignInManager` 结构化登录状态机——Antigravity 支持宿主托管 `agy acp --login`、自动提取官方 Google OAuth 链接、窗口内粘贴回调地址或授权码完成登录，并按 Google `sub` 哈希归档 `0o600` 凭据快照且切号前自动保全未保存本机登录态；Codex / ChatGPT 支持独立 `CODEX_HOME` 多账号隔离（自动镜像非敏感 `config.toml`）与浏览器 OAuth / `--device-auth` 一次性设备码登录；OpenCode 支持独立 `XDG_DATA_HOME` 账号目录与内置终端登录；顶部 Agent 浮层常驻「账号与登录」入口，切号或登录完成后自动清旧额度、重连运行时并强刷 Quota。
### Changed
- **Causal Adaptive Drip 流式自适应帧节流与增量块级 Markdown 规范化**：借鉴 OpenCode Rust `line_reveal` 架构重构 `useSmoothStreamText`，引入连续漏桶速率控制（动态追踪到达速率 `arrRate` 与批间隔 `emaBatchDt`、不对称二阶速度平滑），搭配英文词边界与中/日/韩流畅切分、悬挂 Markdown 块前缀剥离、未闭合 GFM 表格行最多 180 ms 暂留防抖、10 步单调二分边界唤醒调度及空闲零空转；`AcpMarkdown` 同步接入增量顶层块缓存规范化器，每帧仅对末尾活跃块运行 LaTeX / 强调规范化。
### Fixed
- **修复 Generative UI 交互卡片数值不显示与 `Metric` 长数字溢出问题**：扩展 `shared/gen-ui-expr.ts` 表达式求值器完整支持 `**` 幂运算、`===`/`!==`、`??`、科学计数法、`Math.*` 函数与安全值方法，修复嵌套括号误触发深度上限 Bug，并优化 `Metric` 组件自适应排版以防超大数值裁剪。

## [0.3.5] - 2026-12-18

### Changed
- **编辑器标签页与右侧文件树按工作区隔离与记忆**：`useWorkbenchStore` 按规范化工作区路径分桶保存编辑器标签组（`workspaceTabs`）与右侧文件树显隐偏好（`fileTreeByWorkspace`）；切换不同项目的会话时自动切换至目标工作区的打开文件与文件树状态（未开文件的工作区自动收起编辑区释放对话空间），切回原项目原样无缝恢复标签、未保存编辑与光标历史，且跨工作区异步文件读写/监听更新精准落回原工作区分桶不串台。

## [0.3.4] - 2026-12-18

### Added
- **多会话持久「已读 / 未读」与待确认徽标**：新增本地持久化会话已读水位跟踪（`acp_session_read_v1`），后台会话产生新回复或后台运行结束后自动显示未读圆点与 `未读` / `待确认` 徽标，项目折叠头同步汇总未读与待确认计数，进入会话自动消未读，并支持右键手动「标为未读 / 标为已读」。
- **8 会话 LRU 热缓存池（零延迟切换活跃对话）**：引入 `WarmConversationPool`（上限 8 个活跃会话、10 分钟空闲自动驱逐、删除/异常即时清理），切换最近活跃对话直接同步命中热订阅数据，消除冷重载闪烁与延迟。
- **顶部 TitleBar 全局分栏快捷图标与顶栏 `文件` 直达开关**：右上角新增常驻「会话侧栏 / 文件树」布局图标，并在顶栏新增 `文件` 切换按钮。
### Changed
- **AI-Native 工作台布局与顶栏紧凑分段工具条**：水平面板调整为 `会话侧栏 | AI 对话（主视图） | 编辑器/浏览器 | 文件树（最右侧）`（布局存储升至 `acp-workbench-v2`）；顶部 `变更 / 终端 / 浏览器 / 通道 / 运维 / 文件` 收拢进同一条紧凑分段胶囊，窄窗自动折叠进 `…` 菜单。
- **统一单一 Markdown 引擎并瘦身首屏体积**：将 `AcpStandaloneMarkdown`、子会话查看器、`NotebookViewer` 等全部统一至 `Streamdown` 静态模式，移除重复的 `react-markdown`、`@assistant-ui/react-markdown` 与 `math-plugins.ts`；同时按需懒加载 `SettingsModal`、`CommandPalette`、`WorkspacePickerModal`、`ExternalHistoryDialog`、`ProjectSessionsModal` 与 `EditorialDiagramCard`，首屏 JS 降至 `970 KB` gzip，公式 chunk 缩减 `79 KB` gzip。
### Fixed
- **彻底解决主进程异常退出后孤儿 `host.cjs` 残留占用 25005 端口导致二次启动失败**：新增父进程存活看门狗（IPC `disconnect` + 父 PID/ppid 巡检）与 4 秒有界关停退出兜底，主进程退出链路增加 `SIGTERM -> SIGKILL` 升级清理。

## [0.3.3] - 2026-12-16

### Added
- **工作台原生内置浏览器与低成本网页操控（Electron 44 `WebContentsView` + 原生 CDP）**：顶栏新增一键「浏览器」标签页入口（支持多标签、地址栏、前进/后退/刷新、桌面/平板/手机视口切换、可折叠 Console 与 HTTP 4xx/5xx 网络报错抽屉、以及一键弹出独立窗口 / 停靠回工作台）；同时通过 Studio MCP 统一向所有接入智能体暴露 12 个 `browser_*` 工具与内置 `browser` Skill，优先使用极低 Token 消耗的紧凑 AXTree + 短引用 `ref` 快照交互、按需 JPEG 截图，并在遇到登录/2FA/验证码时通过 `browser_request_human` 高亮提示用户在同屏人工接管。
### Changed
- **左侧边栏稳定排序与离开自动清理空会话**：项目分组移除切换工作区时的强制置顶跳动，会话排序改为按真实发消息时间（`lastMessageAt`）倒序——点击查看历史会话或刷新元数据不再乱跳，仅在真正发送新消息时上浮；切换会话、切换项目、点新建会话及应用启动时自动静默清理未发消息、未命名且无草稿/附件的空会话。
### Fixed
- **修复点击「编辑后重发」触发 React Rules of Hooks 异常**：将 `UserMessageView` 中的 `useAuiState` 调用前移至 `if (isEditing)` 早退之前，并补充回归测试。

## [0.3.2] - 2026-12-16

### Added
- **每日 Token 消耗分析图与 30 天统计窗口**：运维看板新增「每日 Token 消耗分析」按自然日堆叠柱状图（支持一键隐藏/显示「缓存命中」以看清每日净新输入、缓存写与输出走势），新增累计输入/输出/缓存/思考明细卡片与 `30 天` 时间窗口。
- **工具调用分布与轮次 Token 均值对比**：新增「工具调用与轮次构成」卡片，基于本地持久化工具记录统计总调用频次、失败率、Top 工具分布与输出体量，并对比含工具轮次与纯对话轮次的真实 Token 均值。
### Changed
- **工作区文件树对齐主流 IDE 行为（默认显示并置灰 `.gitignore` 条目）**：文件树默认仅隐藏 `.git` / `.DS_Store` / `Thumbs.db` 等系统/VCS 内部元数据，本地 `.env`、`.plan/`、`dist/`、`node_modules/` 等被 `.gitignore` 忽略的条目默认显示并以低透明度置灰区分；点击顶部小眼睛可一键隐藏或恢复显示忽略项，文件监听与拖入文件夹引用仍自动跳过忽略目录。
### Fixed
- **修复多步 Agent 轮次 Token 严重少算问题（接入 `@yitom/acp-client@0.4.9`）**：彻底拆离单步上下文水位（`usedTokens / maxTokens`）与整轮累计消耗（`turnSpend`）——Codex 改为按 `total/last` 差分逐 step 累加全轮消耗并提取推理 Token（不再重复计入总计），Claude SDK/CLI 完整保留 `result.usage` 整轮累计并与单步水位解耦，Pi 多步累加与标准 ACP `PromptResponse.usage` 全量归一。

## [0.3.1] - 2026-12-15

### Added
- **可视化显式快捷指令（`/diagram`、`/ui`、`/sandbox`）**：输入框 `/` 菜单新增三个「视图」快捷命令，发送时自动展开为明确的 `render_editorial_diagram`、`present_gen_ui` / ```` ```gen-ui ````、`render_react_sandbox` 渲染指令（支持留空基于当前对话上下文一键生成，气泡保持简洁展示，且自动让位于智能体同名命令）。
### Changed
- **精简 Generative UI 与图表触发引导及内联最小 Schema**：明确区分日常代码问答（坚持简洁 Markdown）与高价值交互/图表场景，并在 `CLIENT_GENERATIVE_UI_HINT`、`present_gen_ui` 与 `render_editorial_diagram` 的工具描述中直接内嵌最小可用示例，减少首轮调用盲盒与额外 Skill 往返。
### Fixed
- **修复升级后旧版 `AGENTS.md` 与内置 Skill 不会自动更新**：为 `~/.autumnflow/resources/` 引入托管块标记与 `.managed-manifest.json` 哈希清单，升级时自动同步未修改的规则与内置技能（含旧版 `v0.2.x` 迁移），同时完整保留用户手动编辑与追加的自定义规则。
- **加固 `render_editorial_diagram` 服务端校验与图表渲染字段兼容**：支持字符串 JSON 解析并拦截空数据返回可操作示例提示；修复流程图 `status: "active"` 高亮与连线标签渲染、四象限 `left/right/top/bottom` 与命名象限兼容，以及时间线 `period` 与 `active` 状态显示。

## [0.3.0] - 2026-12-15

### Added
- **声明式 Generative UI 引擎（33 种组件 + 流式内联渲染 + 0ms 本地计算）**：新增 `present_gen_ui` / `patch_gen_ui` MCP 工具（内置 120 条 LRU 状态缓存）及正文 ```` ```gen-ui ```` JSONL 流式代码块；内置零 `eval` 安全表达式求值器，支持 `computed` 衍生计算、`visibleWhen` 条件显隐、`{{expr}}` 插值、同消息多卡 0ms 跨卡联动（`sharedScope`）与宽画布弹窗，底层全量复用 beUI 图表/选项卡/开关组件及加固版 `SvgVisual` 清洗器。
- **Pi Code Mode 沙箱压缩层（`@earendil-works/pi-codemode` + `quickjs-wasi`）**：`studio-ui` MCP 新增 `/mcp?mode=codemode`（及 `x-autumnflow-mcp-mode: codemode`）双模端点，将 10+ 内置工具压缩为 `search_tools`（BM25 + 紧凑 TypeScript 签名）与 `execute_code`（QuickJS-WASI 隔离执行，支持 64MB 内存上限、死循环中断熔断与跨调用 `store()`/`load()`）；脚本中触发的 GenUI/图表/卡片自动在对话流中直出渲染；顶栏通过 beUI `Switch` 向全部运行时开放 `Code mode` 开关（原生 PTC 与内置 MCP 压缩自动分流）。
### Changed
- **React 沙箱卸载 Babel 升级 `sucrase` 预编译与四主题同步**：移除约 3 MB 的 `@babel/standalone`，改用同构 `sucrase` 同步预编译（懒加载 chunk 降至 53 KB gzip），将四套宿主语义主题 CSS 变量注入预览 iframe，并将默认内联预览高度收紧至 `280px`（支持一键全屏展开）。
### Fixed
- **修复 1x DPI 下的 `useStickToBottom` 亚像素空转与会话切换锚点**：修复 `scrollTop` 在 1x DPI Chromium 向下取整导致 `rAF` 缓动贴底循环在距底部 2px 处持续空转及未及时向向上滚动让权的问题，同时完善会话切换滚动锚点保留与侧栏按任务创建时间排序。

## [0.2.11] - 2026-12-15

### Added
- **终端与对话联动**：支持将集成终端选中输出与单次命令结果附加到对话，并通过会话级只读 MCP 工具授权查询终端结果与活跃状态。
- **应用内富媒体文件渲染与跨目录直达**：新增 `/api/universal/fs/raw` 原始文件流接口与原生工作台预览，点击聊天或文档中的本地文件链接（含工作区外同级文档仓、锚点与 `file://` 路径）直接在应用内渲染 Markdown（含本地图片与内部链接）、隔离沙箱 HTML、SVG、图片与 PDF，不再跳出到外部浏览器，并为 Electron 主窗口补齐 `will-navigate` 导航守卫。
### Changed
- **高危与长命令审批折叠至 5 行**：权限审批卡、高危运维提示与多分支提问卡片对超长标题/命令默认折叠显示最多 5 行（高危场景默认收起参数详情），确保批准/拒绝/二次确认按钮立即可见。
- **侧栏项目按活跃度排序与长会话阅读锚点**：侧栏工作区按最近活跃会话排序；会话切换与窗口缩放时保持阅读段落锚点，历史翻页改为按游标分页。
### Fixed
- **修复长会话触发 Chord 16 MiB 线缆上限导致无法加载**：为 `StudioChordHost` 启用 `nodeCompression` 传输压缩，对 `transcript` 初始加载、实时追加与 `loadEarlier` 实施字节预算切片并去除 `af.user` 重复图片存储，同时在会话同步失败时明确展示错误与重试/新建入口。
- 运维面板的「让 AI 诊断」仅发送健康状态、聚合指标和匿名分组。Agent 名称、追踪标识、进程号、服务地址及数据库路径保留在本地。
- Linux 系统包更新后以当前用户重新启动，避免下次更新无法申请管理员权限。受限进程可以直接定位已下载的安装包。安装失败后，退出时仍会检查运行中的任务。

## [0.2.10] - 2026-12-15

### Added
- 分支与工作树面板支持从已有分支检出独立工作树、检查分支占用、锁定与解锁，以及移除干净的工作树并保留分支。
- 工作树可直接打开终端，终端分支入口可审查对应目录的 Git 变更。PTY 续接时可补回断线期间的近期输出。
- Linux 交互式终端按标签跟踪 shell 当前目录，Git 入口随目录切换，移除工作树时也会检查已进入该目录的集成终端。
### Changed
- 直接插话和从队列插话时，输入框上方立即显示消息预览和发送状态。当前轮次保留最近一次插话的回执，可跳转到带「本轮插话」标记的原消息。
- 集成终端移入会话工作区，默认收起，单终端合并工具栏，支持拖动调高。同一项目的会话独立保留终端标签、分屏、浮窗与展开状态，草稿首次发送后延续原来的 shell。
### Fixed
- 整文件放弃修改前重新核对审查时的文件与暂存版本。提交前核对分支、HEAD 与暂存区，避免在其他工具切换分支后误提交。
- 修复 Git 差异将正文误判为文件头的问题，显示文件模式变化。差异超过 2,000 行时禁用分块操作和整文件放弃。

## [0.2.9] - 2026-12-14

### Added
- **Git 远程与 PR**：支持在「代码变更」中添加远程、查看跟踪分支与提交差异、抓取、检出、快进拉取和非强制推送；可用 GitHub CLI 查询和创建同仓库 PR（默认草稿）。
- **工作台消息队列、Git 审查与集成终端增强**：支持暂停/继续队列、队列项行内编辑、拖拽/键盘重排、打断当前轮次与一键清空；增强「代码变更」的暂存/取消暂存与中文路径解析；集成终端支持左右分屏、停靠/浮窗切换与主题自适应，并修复 MCP 清单交互卡片渲染。
- **任务完成系统通知**：每轮 `done / error / cancelled / interrupted` 结束时，若所有 AutumnFlow 窗口都不在前台，通过 Electron 原生 `Notification` 弹出 Agent、会话名与结果摘要；点击通知聚焦窗口并切回对应会话。窗口在前台时不打扰，多窗口按会话 + 轮次去重。
- **新增用户入门指南**：在 `docs/user-guide/` 补充「创建第一个会话」「回到昨天的工作」「只批准一次小修改」三篇分步教程，并在 `README.md` 顶部提供入口。
### Fixed
- **自动恢复不再显示为用户的「继续执行」气泡**：后台重启后的自动续跑仍会正常执行，但 `auto-resume-*` 内部提示词不再投影为用户消息；Durable transcript 仍保留该 entry，用于熔断计数、Fork/Rewind 与审计，聊天界面只显示助手的续跑结果。
- **将 ACP 静默超时调整为 30 分钟**：v0.2.8 为长命令完全移除了 300s 静默上限；现在保留 30 分钟兜底，既能覆盖长构建、全量测试与缓冲输出的命令，也能回收真正挂死的轮次。

## [0.2.8] - 2026-12-14

### Added
- **可观测性总览升级为 beUI 图表与真实 token 记账**：运维面板改用 beUI 的柱状图、环状图、状态条与 XY 图表，新增按会话与轮次聚合的真实 token 核算（区分未缓存输入、缓存读、缓存写、输出与思考 token，并按 Durable entryId 去重，避免 Fork 祖先轮次重复计数），刷新改为平滑轮询；补齐图例、悬浮提示、数据表与键盘可访问检查。

### Changed
- **合并后台碎片消息到上一条助手气泡**：`stopReason="background"` 的迟到消息不再各自生成一张 0.9s 工具卡/思考卡；投影层把它们合并进前一条 assistant 气泡，保留文本、思考、工具与最新 entryId，并按字段合并 usage，底部额度信息不再因碎片卡缺失。分组沿用首条消息 ID，后续后台片段原地更新，不产生新分支。
- **修复助手消息下方的幽灵分支计数 `2 / 2`**：流式中的 `live-<turnId>` 与落盘后的 `entry-<id>` 曾是两个不同 message id，assistant-ui 会把旧 live 消息保留为同父分支；现在 live 与 settled 统一使用 `turn-<turnId>`，并在不支持分支切换的 external-store runtime 中隐藏 BranchPicker，避免每条回复都出现无意义的 `2 / 2`。

### Fixed
- **修复长命令静默 5 分钟被误判超时**：`session/prompt` 不再使用 SDK 默认的 300s 无活动上限。长构建、全量测试或 `cmd | tail` 这类缓冲输出的工具可能长时间没有 ACP 事件，旧逻辑会在任务仍在运行时抛出 `ACP_PROTOCOL_ERROR: 请求超时 (300s 无活动)`；现在只保留用户主动停止、进程退出与传输错误检测。
- **修复无工作区会话被每个新项目重复展示**：侧边栏不再把 `cwd` 为空的会话归入当前工作区，而是固定放入「未归档」分组；新建项目时不会再出现「你好」「未命名会话」这类历史遗留项。
- **启动时修复历史遗留的无工作区会话**：新增 `repairOrphanConversations`，能从工具调用中唯一确定工作区时回填 `cwd`（例如把旧的「你好」会话归回 autumnflow），并删除从未收到消息的空占位会话；有内容的真实历史不会被删除。

## [0.2.7] - 2026-12-14

### Changed
- **权限/提问交互改为输入框上方内联小卡片**：`InteractionPanel` 移除全屏遮罩与居中弹窗，改为贴近 composer 的紧凑卡片（最大 640px、内部滚动），补齐自动焦点管理（打字时不抢焦、关闭归还焦点）与 `Esc` 快捷取消；原生 `request_permission` / `elicitation` 仍走系统自己的交互层。
- **收紧 MCP 富卡片边界**：`show_interactive_card` 的 decision / checklist / metrics / form 数据为空或选项不足时直接返回工具错误；工具描述与 MCP instructions 明确权限审批、是/否确认走 ACP 原生 `request_permission` / `elicitation`，不再渲染空决策卡。
- **高危命令权限预览默认折叠为 10 行**：终端工具卡的超长命令（Python/Shell heredoc 等）不再一次性铺满整屏；超过 10 行时显示「展开全部（N 行）」，展开后可再次收起，审批时不再需要滑过整段脚本。
- **通过 shadcn CLI 集成 beUI `TodoList`、`ToolApproval`、`ToolResult` 与 `ContextMeter`**：消息内执行计划卡片（`acp.plan`）升级为 `@beui/todo-list`（可折叠、动态进度计数、SVG 状态形变、完成后自动收起）；标准工具权限审批升级为 `@beui/tool-approval`（语法高亮命令预览与 10 行折叠、单次/始终允许/拒绝一键操作，多题选项卡继续走 `@beui/approval-card`）；展开的工具执行详情升级为 `@beui/tool-result`（带一键复制、JSON/Bash 懒加载语法高亮与状态徽标，保留大输出溢写与 exit 1 无匹配分级）；顶栏上下文用量升级为 `@beui/context-meter`（环形占比、分段明细、预警变色与一键压缩）。
- **清爽化工具调用列表与消息内上下文条**：`ToolActivityPanel` 折叠行移除重复的绿色 `exit 0` 边框胶囊、常驻灰框「终端打开」按钮（改为悬停/聚焦渐显）及冗余 `成功` 列，自动剥离 `/usr/bin/zsh -lc` / `/bin/bash -c` 外壳前缀；消息内 `ContextBar` 改为无边框单行微型内联进度条；抽离共享按需 Shiki 高亮器到 `src/lib/shiki-highlighter.ts` 并清理废弃 `CodeComparison` 与 `SessionControls`。
- **会话结束后仍接收并持久化 ACP 后台事件**：`RuntimeManager` 不再只处理活跃轮次内的事件；turn settle 之后到达的 `agent_message_chunk` / `agent_message_item` / `agent_thought_chunk` / `tool_call(_update)` 会先进入短暂缓冲，再以 `userEntryId=null` 的后台 assistant turn 写入 Durable transcript（真实新一轮开始前先冲刷缓冲，并已补充真实 stdio 迟到消息与 Fork/Rewind 回归测试）。
### Added
- **后台任务实时状态条、SQLite 持久化与崩溃重启自动续跑**：输入框上方新增 `BackgroundTasksBar`，统一展示跨回合宿主命令、运行中子智能体、空闲期 `opencode/child-session` 子会话与后台流式消息，支持查看/刷新终端日志、手动终止、一键开启「完成后唤醒」与已完成/中断任务一键回报；后端新增 SQLite WAL 文档 `BackgroundTasksDoc` 持久化任务元信息，进程崩溃或重启后 `recoverAfterRestart` 自动结算为 `interrupted` 并在开机恢复时按 30 分钟窗口与 2 次熔断策略自动续跑。
### Fixed
- **修复 Codex 调用内置 `studio-ui` 富卡片触发 300s 超时**：为全部 6 个 `studio-ui` 工具补齐标准 MCP 只读/封闭世界 `annotations`（`readOnlyHint: true`、`openWorldHint: false`），并在 `InteractionBroker` 中对零输入 `studio-ui`（及 `auto_all` 下无字段 MCP 审批）elicitation 做双保险自动放行；同时修复富卡片失败降级未提取对象 `rawError.message` 的问题。
- **收窄可观测性总览载荷并分离 MCP 长连接计数**：`/api/universal/observability/overview` 的 `recent` / `recentErrors` 不再携带完整 `spans` 明细且窗口扫描改为摘要投影；MCP v2 无状态服务将 `subscriptions/listen` 长连接 SSE 流独立计入 `activeStreams`，不再占住 `activeRequests` 或悬挂长时请求 span。
- **优化长文本流式投影与 Markdown 复杂块增量扫描**：`TurnEventProjector` 尾部追加改为 O(delta) 增量 `appendText` 提交并同步占位生成式工具卡片顺序；`useSmoothStreamText` 接入 `createIncrementalComplexMarkdownScanner` 复用已闭合块前缀，避免每次流式增量全量重扫全文。

## [0.2.6] - 2026-12-13

### Added
- **排队消息插队与立即引导（Steer / Prioritize）**：支持对排队中的提示词一键「置顶优先」或直接「立即引导（steer）」注入当前进行中的轮次，仅在引导成功后移出队列，失败不丢提示词。
### Changed
- **升级底层 SDK 至 `@yitom/acp-client@0.4.8` 与 `@agentclientprotocol/sdk@^2.15.0`**：完整接入 Codex `agent_message_item` / `messageId`、结构化重连通知以及 Codex / Claude / Pi 统一单步 `promptTokens` 与缓存明细。
- **流式输出全面改为动态背压与原生高刷**：移除后端 `32ms` 与前端 `16ms`/`32ms` 固定限速硬编码，修复 `Progress` 按累计全文长度计算休眠导致长回复降速的问题，改为 Chord `appendText` 增量写入与原生 `requestAnimationFrame` 动态帧率推进。
### Fixed
- **Codex 重试回滚、多段隔离与 `messageId` 幂等去重**：`TurnEventProjector` 改为按 `messageId` 索引的有序段表，自动回滚重连前截断草稿并在气泡内可折叠展示重试详情（不污染历史流）；即使 `tool_call` 先于 `completed` 到达或终态重复回放也严格原地更新，杜绝正文重复渲染。
- **桌面端黑屏全链路加固**：Windows 启动禁用 `CalculateNativeWinOcclusion` 防止锁屏/息屏/切屏丢失 DirectComposition 合成表面；新增 GPU 进程崩溃自动重绘与连续崩溃兼容模式降级、`powerMonitor` 唤醒/解锁重绘、窗口无响应检测、`did-fail-load` 主帧重连、连续 OOM 安全恢复（`?recover=oom`）、正式版 `Ctrl/Cmd+Shift+R` 强制重载入口与全根 `<ErrorBoundary>` 兜底。
- **消除流式重渲染风暴并修正缓存命中率与内存细节**：拆分 `StudioChatPane` 隔离高频流式订阅，移除普通工具在 `assistant-ui` 中的冗余大输出引用，修复 `citations` 流式结束漏更新与 `seenMessageIds` 无界增长，归一化 Codex / Claude 单步缓存命中率口径；在 `package.json` 声明 `trustedDependencies` 确保 Linux 打包稳定构建 `node-pty`。

## [0.2.5] - 2026-12-12

### Added
- **本地优先可观测性与 AI 原生运维看板**：接入 `@earendil-works/pi-telemetry` + Chord SQLite recorder，默认把 turn / session / prompt / settle / MCP / recovery 的 span、metric 与 event 写入 `~/.autumnflow/observability.sqlite`（保留 7 天）；新增顶栏“运维”看板、吞吐与 P50/P95、Agent 对比、最近错误、Trace 瀑布、服务健康与一键 AI 诊断。只采集 ID、耗时、状态、工具名称/类型与错误类型，不采集提示词、工具输出正文、路径或错误 message 正文。
- **MCP v2 全链路无状态化**：`studio-ui` 迁移到 `@modelcontextprotocol/server` / `client` / `node`，使用 `createMcpHandler` 为每个 HTTP 请求独立构造 MCP server，现代客户端协商 `2026-07-28`，旧 ACP 客户端保持 `legacy: "stateless"` 兼容；移除 session map、GET/DELETE 会话生命周期和旧 `data` 结果字段，能力开关在下一请求立即生效。
### Fixed
- **修复可观测性数据完整性与隐私边界**：同进程 `close()` 后可重新初始化；错误正文不再落库；总览窗口改用 cursor 分页扫描并在超过 5,000 轮时标记截断；最近错误从完整窗口筛选；排队提示词数改为真实 `InboxDoc` 汇总；本地模式不再误报为 Daemon；MCP 活跃客户端与活跃请求计数拆分。
- **根治长时间运行会话的渲染进程 OOM 黑屏问题**：
  - 后端 `TurnEventProjector` 对非生成式工具的结构化对象 `rawOutput`、`rawInput`（如 Codex 镜像的整份 `commandExecution`）、`rawError` 与 `content` 统一接入体积裁剪与 `ToolOutputSpool` 磁盘溢写，并将默认增量提交节流调至 `32ms`；
  - 前端 `durable-view-adapter` 与 `acp-assistant` 全面建立 `WeakMap` 缓存并恢复结构共享，避免单条流式增量触发全量历史消息与工具卡片重建；`ToolActivityPanel` 默认窗口化挂载最新 30 项且折叠态跳过重型序列化，`ReasoningPanel` 对超长实时思考链做尾部窗口预览，修复 `MessageScroller` `MutationObserver` 防抖恒为 `0ms` 的 Bug；
  - Electron 壳层 `render-process-gone` 新增 60 秒退避自动重载与连续崩溃原生恢复对话框，不再停留在无按钮黑屏窗口。
- **统一流式增量渲染与光标同步，消除切回运行中会话的整段重播**：移除旧版 `StableTextPart` `resumeAt` 双帧重挂、`fps-adaptive` 死代码与 `Streamdown` 内置 `opacity: 0` 词级延迟动画，由 `useSmoothStreamText` 作为单一揭示引擎（存量/大跨度快照瞬时到位、仅真实增量平滑推进，光标与最后一个可见字符严格同帧贴合），并新增真实 Electron E2E 集成回归门禁。

## [0.2.4] - 2026-12-11

### Changed
- **TypeScript 开启全量 `strict`**：在原有 `strictNullChecks` 基础上补齐 `noImplicitAny`、`strictFunctionTypes`、`strictBindCallApply`、`strictPropertyInitialization`、`noImplicitThis`、`useUnknownInCatchVariables`、`alwaysStrict`；`src/`、`server/`、`shared/`、`desktop/` 不再使用显式 `any`，外部输入统一先收窄为 `unknown`。`bun run typecheck` 与 `bunx vitest run` 全绿。
- **文档补齐当前架构**：新增 `docs/06_current_architecture.md`，重写 `docs/README.md` 索引，修正 README 中过时的 `3004` 端口、测试命令和文档入口；将 00–05 等 Antigravity 适配器时期的文档标记为历史资料，避免与 0.2.x 的 Durable + Chord + Daemon 架构混淆。
- **测试代码清零显式 `any` 并接入全量 strict**：`tests/`、`e2e/` 的 142 处测试夹具 / mock `any` 全部收窄为 SDK 类型、`ComponentProps`、`Partial<State>` 或局部的 `unknown` + 守卫；新增 `tsconfig.test.json`，`bun run typecheck` 现在同时检查 app、desktop 与 tests/e2e；并修复 76 处测试 strict 类型漂移（SDK mock 签名、旧 fixture 缺字段、React 19 `children`、`Storage` mock 等）。新增 `scripts/check-no-any.ts`（基于 TypeScript AST，不受注释里的英文 “any” 干扰）和 `bun run check:any`，CI 在 typecheck 后执行，防止回归。
- **代码变更弹窗改用统一行级 diff**：`GitChangesModal` 的前后对照不再把整份文件交给 `CodeComparison`（该组件的 `transformerNotationDiff` 只识别 `[!code ++]` 标记，普通 git diff 不会产生任何行级高亮），改为复用 `FileDiff` 的 `DiffLines` 核心：前后对照与统一视图共享同一份 `parseUnifiedDiff` 结果，支持行号、hunk 头、增删行对齐、拖选与长行换行；`FileDiff` 的 diff 配色同步收敛到 `success` / `destructive` 语义 token，UI 审计保持 0 违规。
### Added
### Fixed
- **修复终端 / 搜索 / 改文件命令提及生成式工具名时被误劫持为空交互卡片**：抽离严格的 [generative-tool-matcher.ts](src/components/assistant/generative-tool-matcher.ts)，按工具 `kind` / `name` 与 `rawInput.command` 直接排除 shell、读/改文件与检索类内置工具，仅认领真实的 `studio-ui` MCP、Antigravity `call_mcp_tool` 及带显式调用上下文的 OpenCode PTC 沙箱调用。

## [0.2.3] - 2026-12-11

### Added
- **POSIX 用户工具链 `PATH` 自动补全（`server/universal/platform/shell-env.ts`）**：桌面壳（Electron）、网关与独立常驻 Daemon 启动时自动发现并合并 `bun`、`fnm`、`nvm`、`volta`、`mise`、`asdf`、`nodenv`、`cargo`、`go`、`opencode`、`~/.local/bin` 与 Homebrew 路径（缺失 `node` 时带 1.5s 超时回退探测登录壳 `PATH`），确保从桌面图标启动后拉起的 Codex / Claude / Antigravity 等智能体与本机终端拥有一致的 `node` 与工具链环境。
- **终端工具卡片精准区分只读查询 `exit 1`（无匹配）与真实失败**：在保留真实 `exit 1` 徽标的前提下，识别末尾为 `rg` / `grep` / `git grep` / `command -v` / `which` / `test` / `diff` 且无真实错误输出的 POSIX 未命中退出码，以中性「无匹配」状态展示并避免误计入「失败」统计；测试断言失败、编译错误及 `exit >= 2` 仍保持醒目红色「失败」。
### Fixed
- **修复同一会话并发提交与重试去重一致性**：将轮次启动、排队入队与队首接续收拢到同一数据库事务，确保并发发送只启动一个活跃轮次且其余请求按序入队；重放同一 `requestId` 时稳定返回原轮次 ID，不再覆盖或错返当前运行轮次。
- **修复发送图片 / 文件附件与 `@` 引用报 `SendPrompt: args/blocks/0/name: missing`**：新增 `normalizeDurablePromptBlock` 统一规整粘贴图片、嵌套 `resource` 与 `resource_link` 附件块，补齐 `name`/`blob`/`mimeType` 严格 JSON 字段并与 Chord `PromptBlockSchema` 完全对齐。
- **修复连接未安装或不在 `PATH` 中的智能体 CLI（如 `opencode`）导致整个网关进程崩溃并报 `AgentConnect: the link closed`**：在 `ManagedAgentRuntime` 启动子进程前校验可执行文件并挂接 `child.on("error")` / `stdin.on("error")` 防护，同时在 `desktop/host.ts` 隔离可恢复的子进程 `ENOENT`/`EPIPE` 错误，不再拖垮网关或其他正在运行的会话。
- **收敛智能体选择至新建会话场景**：已有会话在顶栏状态芯片内锁定当前绑定运行时并提供一键「新建会话切换」，防止会话中途误切智能体或污染当前会话状态；「新会话设置」弹窗内选择运行时仅在确认创建新会话时生效。

## [0.2.2] - 2026-12-11

### Added
- **默认后台自动下载更新与 Linux `.deb` 原地更新**：开启自动更新后，在支持原地安装的平台（Windows NSIS / Linux AppImage / Linux `.deb`·`.rpm`·`.pacman` / 已签名 macOS）发现新版即默认后台自动下载并弹出「重启并更新」（支持新窗口状态同步与可关闭进度提示）；新增通过 `resources/package-type` 识别 Linux `.deb`/`.rpm`/`.pacman` 并启用 `electron-updater` 原生原地安装重启，不再强制跳转浏览器手动下载。

## [0.2.1] - 2026-12-11

### Added
- **侧栏会话 5 档生命周期与存活状态指示**：打通 Durable `lastTurnStatus` 与常驻 Daemon 热连接集合 `attachedConversationIds`，在侧栏按优先级展示「等待审批（琥珀呼吸点）」「运行中（绿呼吸点 + `+N` 排队数）」「中断待继续（琥珀点 + `中断` 徽标）」「热连接存活（柔和静绿点）」与「已休眠（低对比度灰，发消息自动唤醒）」。
- **双层权限透传、多题选项卡与计划交互闭环**：
  - 对齐 `tele-bot` 双层权限体系：保留智能体原汁原味模式并修复 `modeId` / `modes.currentModeId` / `configOptions[mode]` 三处联动同步，同时在 Durable 层与输入区新增会话级**宿主审批策略**（`全自动 / 只读自动 / 人工审批`），严守提问、安全警告与高危运维强制人工确认红线；
  - 打通结构化多题选项卡（`questions` 与 `outcome.answers: Record<string, string[]>`），支持多题步骤切换、单选/多选复选框及自定义自由文本回传（兼容 Claude `AskUserQuestion`、Codex、Cursor、Antigravity 等方言）；
  - 完善执行计划（`plan`）进度展示与提议方案（`plan_proposed`）「批准并执行 / 忽略」交互，并修复正文首字前下发执行计划时被等待胶囊遮挡的问题；新增覆盖全部链路的全栈 Chromium Web E2E 实测。
### Fixed
- 修复聊天区「跳到最新」按钮因混用 `variant="outline"` 与 `bg-primary text-primary-foreground` 导致深色/纯黑主题下被 `dark:bg-input/30` 覆盖成深底暗字的问题，统一改为 `variant="default"` 确保四套主题下均为高对比度反相显示。

## [0.2.0] - 2026-12-11

### Added
- **SQLite Durable 持久化内核（`server/durable/`）**：基于 `@earendil-works/pi-durable` 与 `@earendil-works/chord` 建立单一 WAL 事实源（`~/.autumnflow/autumnflow.sqlite`），统一持久化会话目录、每轮完整 transcript（含思考链、工具调用、计划、用量、产物）、流式快照（`LiveTurnDoc`）、待发送队列（`InboxDoc`）、待处理审批/表单、MCP 与技能开关及自定义 Agent；超大工具输出自动溢写至 `~/.autumnflow/tool-output/` 并支持按段分页查看。
- **独立常驻 StudioCore Daemon 与崩溃重启自动续跑（`server/daemon/`、`server/runtime/`）**：将 SQLite 内核、ACP 子进程与活跃轮次托管至独立常驻进程，支持 `--drain` 优雅排空与无缝重启；进程发生 `SIGKILL`/OOM 等异常崩溃后，重启默认自动基于 SQLite WAL 上下文（原始目标、已完成/中断工具、末尾输出摘要）续跑未完成任务并按 FIFO 顺序排空队列，内置防死循环熔断器（连续 2 次中断自动熔断并退回手动一键「继续执行」）。
- **Chord 实时状态与生命周期引擎（`shared/contracts/`、`server/chord/`、`src/lib/chord-client.ts`）**：通过 `/api/chord` WebSocket 提供 `StudioCatalog`、`ConversationList`、`ConversationView`、`AgentRuntime` 四大严格 Schema 校验的增量同步契约，多窗口实时同步并彻底移除手写 SSE 重连循环、三套前端流式 reducer 与权限/提问轮询。
- **`@yitom/acp-client` 原生工具与方言全面接入（`server/runtime/`）**：收拢为 9 个单最佳内置运行时（`codex`、`claude`、`antigravity`、`opencode`、`cursor`、`copilot`、`gemini`、`deepseek`、`pi`），全部走 `AcpClientEngine` 并接入原生能力：实时插话（`steer`）、检查点 Fork、对话/文件回滚（含 Dry-Run）、上下文压缩（含聚焦指令）、模型族与原生思考档位联动、会话级 `trustedMcpTools` 一键信任、Antigravity 安全警告横幅与 `McpConnectionHealth` 监控。
- **120fps 流式渲染与思考/工具分栏面板（`src/components/assistant/`、`src/lib/streaming-markdown.ts`）**：升级刷新率无关的平滑流式输出（`τ = 60ms` 代理对安全切分、`τ = 34ms` 阻尼跟底、代码块/表格/数学公式防闪烁批释放），彻底分离「思考过程」与「工具执行」面板，补齐欢迎页与侧栏多运行时切换入口，并对齐工具卡片布局。
- **全栈门禁与工程质量基建**：新增 UI 语义色审计脚本（`bun run audit:ui`）、全栈 Chromium Web E2E（覆盖独立 Daemon + Chord + 真实 `SIGKILL` 崩溃自动恢复 + 多运行时切换），CI 升级为并行构建、双系统单测与 4 分片 Electron E2E，Release 增加前置 `preflight` 校验与单次建版防竞态。
### Fixed
- 修复带附件提示词在 ACP 线上重复发送文本的问题；补齐 Elicitation 表单/URL 弹窗宿主能力与会话隔离；修复子智能体（`opencode/child-session`）事件串入主会话与 prompt 总用量覆盖上下文窗口的问题；修复桌面打包后内置技能目录路径解析与标题栏主题重试定时器卸载竞态。
- 修复工具调用 UI 的多项根因问题：非终端工具不再被误判为终端行（`isTerminal` 严格匹配 `widgetKey === "terminal"`）；折叠状态的 `ToolRow` 不再预先挂载详情与轮询终端；移除残留死代码组件并接入溢写输出分页查看器；宿主文件读取补齐流式字节上限与防符号链接逃逸校验。
- 消息入场动效改成**由状态决定**而不是由组件挂载决定：消息上记一个"已播过"的标记，播完写回。切会话、重启都不会把整段历史重放一遍；新到达的消息照常播一次。回放出来的历史消息直接标记成已播过。
- 修复切回后台会话时主界面变回"静态历史"的问题：以前切回来会先用本地缓存瞬间渲染，随后又拿 agent 的历史回放把消息整个替换掉——回放是重建的死快照（用户消息带着注入的上下文原文、工具调用和卡片都是重新生成的、展开状态全丢）。现在本地已有消息就不再回放覆盖，回放只给真正的冷会话铺底。
- "在跑"改成**按会话**记录：多个会话可以同时在跑、互相不顶掉；任何一轮结束只清自己那一格，不再无条件把全局状态置成"空闲"。切回一个还在跑的会话，输入框和队列立刻是运行中状态，侧栏的"运行中"标记也按会话显示。
- 会话状态和界面彻底解耦：每个会话在 store 里有自己的一格（消息、轮次、队列、草稿、附件、用量、模式、运行状态、展开状态、滚动位置、打字机进度），视图只是一个指向当前会话的指针。切会话只是换指针，组件卸载/重挂不影响任何会话。随之修掉：
  - 后台那一轮结束时把"运行中"清到了正在看的会话上、轮次状态写进了别的会话、用量/标题/模式覆盖当前会话；
  - 停止按钮停的是"最后发起的那一轮"而不是当前会话的那一轮；排队的消息可能在别的会话结束时被发进当前会话；
  - 切回一个还在流式输出的会话，正文从头重打一遍（现在接着已经打出的部分往下打）；
  - 切回来卡片收起、滚动位置回到底部（现在按会话原样还原）；
  - 切回来工具调用/卡片丢失（落盘的冻结快照不再回填实时视图）；
  - 打字时拒绝审批只拒当前会话的请求，不再连带别的会话。
- 修复并行两轮时事件流用错中断信号的问题：每轮改用自己那次的 controller，不再读全局最新的那一个（否则停 A 会话可能掐断 B 会话的流）。
- 修复中文输入法打不进去的问题：回车确认候选词时，微信/搜狗这类输入法会在组词结束之后才发按键事件，此时"正在组词"的标记已经是 false——这个回车被当成"发送"，字一出来就被清掉了。现在按同一套组词判断（含 keyCode 229 的兜底），确认候选词不会再触发发送。
- 输入框改成直接显示按会话存的草稿（不再靠"每次渲染把草稿写回输入框"去兜竞态）：切会话、发送失败还回提示词、命令/引用插入都只改这一份，不会在组词过程中动文本，也不会跟输入法打架。

## [0.1.19] - 2026-10-22

### Changed
- 网关与 MCP 的默认端口挪到 25000–30000 段：生产网关 `25005`、WSL 原生网关 `25006`、MCP `25920`（开发版网关 `25015`、MCP `25930`、Vite 页面 `25188`）。原来那批端口（13005 / 13006 / 13920）落在 Windows 的动态端口范围 1024–15000 里，任何程序的出站连接都会随机占用它们，撞上时系统拒绝监听并报 EACCES。升级后本机默认基址自动切到新端口，WSL 模式里存的旧基址也会一并搬过去。
### Fixed
- 修复应用偶发"启动失败：Gateway 无法监听 127.0.0.1:13005: permission denied"：端口被别的程序当成"临时端口"占着时（Windows 动态端口范围 1024–15000，出站连接会随机占用里面的端口），绑定监听报的是 EACCES（"permission denied"）而不是通常的"已被占用"——看着像权限/防火墙问题，其实只是撞了临时端口。现在这种撞车会自动往后找一个能用的端口，应用照常启动，页面基址跟着实际端口走；真有人监听（另一个实例）仍然会明确提示，不会静默开出第二个实例。

## [0.1.18] - 2026-10-22

### Added
- 工作台新增会话隔离的端到端测试：一个会话在跑时，另一个会话发消息直接发出去（不进队列），换会话不会取消正在跑的那一轮；同一个会话里再发一条仍然进队列。
### Changed
- 输入框的草稿改成**按会话保存**：每个会话各存各的输入内容，在会话之间来回切换不会丢自己打的字，切回来还在。草稿归全局状态管（不再寄居在聊天库的临时作用域里），发送失败时还回来的提示词也走同一条路。
- 左侧会话列表改成**跨运行时**展示本应用用过/打开过的会话：每个会话绑定一个运行时（一个会话只对应一个运行时，一个运行时可以有多个会话），列表里标出绑的是谁，正在跑的那一轮会亮一个点。点别的运行时的会话会先切到那个运行时再打开。
- 切换运行时改为「打开那个运行时 + 新建/接上它自己的会话」，不再把当前会话改绑过去；切换也不会取消正在跑的那一轮。
- 聊天里的工具调用行改为紧凑的单行展示：状态标签（"正在调用 <工具名>"）只占一行，工具名/命令再长也不展开成三行；`· 工具调用 · N` 不再被挤到边缘竖排。整行仍可点开看详情。
- 「MCP 与技能」弹窗加宽（680 → 880px），工具/技能的标识与说明不再挤成窄条。

## [0.1.17] - 2026-10-21

### Added
### Fixed
- 修复会话之间互相串扰：一个会话在跑时，另一个会话发消息会被塞进"排队中"，排队的提示词也可能跑到别的会话去。现在排队挂在**所属会话**上，"忙不忙"也按会话判断——别的会话在跑，这边照发不误。
- 修复切换会话会把正在跑的那一轮"忘掉"的问题：切走只该是不再盯着它，智能体那边该继续跑（后端本来就支持这一轮继续跑、前端回头再挂上）。现在切换会话不再清掉运行状态。
- 修复按回车没反应、消息静默留在输入框里的问题：发送原先走 assistant-ui 的 `composer.send()`，它在运行时就绪前是个空操作——刷新页面后恢复会话的那段时间里按回车，消息根本没发出去（生成中同理）。现在发送一律交给应用自己处理（忙就排队、不忙就发），不再依赖那个库的内部状态。
- 修复打开工作区文件夹很慢的问题：目录选择器每次都会顺带探测 WSL 发行版（`wsl.exe -l -q` 冷启动要十几秒），而 WSL 快捷项和目录列表在同一个响应里——**哪怕你选的是本地 Windows 目录，也一样被它拖住**，实测本地目录要 1.8 秒。现在发行版列表改为后台预热 + 缓存（10 分钟），请求路径不再等 wsl.exe，家目录探测结果也缓存下来；目录列表本身改成异步并行 stat。本地目录实测从 1.8 秒降到 50 毫秒左右，WSL 快捷项在弹窗里异步补上。
- 修复提交时界面卡在「提交中…」的问题：git 路由用同步子进程执行 git 命令，会把整个网关的事件循环堵住。智能体提交时会连续写文件，文件树每次变动都问一次 git status，于是回应提问、聊天流全排在后面——你点「提交」后按钮一直转圈。现在 git 与工作区搜索都改成异步执行，慢的 git 命令不再拖住其它请求。
- 修复工作台文件树极慢、甚至完全打不开文件的问题：文件监听的初始化会遍历整棵工作区，而忽略名单里只有 node_modules 和 .git——一个 Go 项目的 .cache/gomod（十几万文件）能把这次遍历拖到一分钟以上，期间网关的 fs 队列被占满，打开一个文件要等上几分钟。现在构建产物与工具缓存目录（.cache、.local、dist、target、vendor、.venv 等）不再参与监听，实测扫描从 63 秒降到 0.15 秒、打开文件从 3 分钟降到 1 毫秒。
- 修复文件接口占用网关事件循环的问题：列目录原本对每个条目同步 stat 一次（文件树根本不用 size/mtime），读文件也是同步读取。现在全部改成异步，列目录只做一次 readdir。
### Changed
- 文件树的展开动效换成弹簧：树枝连接线向下生长、文件夹开合图标弹簧互换、展开箭头弹簧旋转（移植自 beUI 的 file-tree，用户开启"减少动态效果"时不播）。文件树仍是懒加载 + 虚拟滚动的实现，拖拽引用、行内重命名与 git 徽标都保留。
- Markdown 文件的视图切换改名：**预览 / 所见即所得 / 源码 → 阅读 / 编辑 / 源码**。三个都是两字，宽度一致；「所见即所得」是老派直译，说的是技术特性而不是"我能不能直接改"；「预览」一词在应用里原本还表示"临时标签页"，容易混淆。
- 文件树现在尊重项目的 `.gitignore`（和 VS Code 一致）：被忽略的目录与文件默认不显示，工具栏新增一个开关可以临时把它们显示出来。规则按 .gitignore 的 mtime 缓存，改完立即生效；文件监听也用同一套规则。
- 目录条目过多时不再悄悄截断：文件树会明确提示"该目录有 N 个条目，已显示前 M 个"。
- 工作台的文件树与编辑器现在有端到端测试：被 .gitignore 忽略的目录不进树、点开文件能在编辑器里看到内容。

## [0.1.16] - 2026-10-20

### Changed
- shadcn 组件层整体切到 Base UI（CLI 的 `base-nova` 预设）：`components.json` 的风格改为 `base-nova`，`ui/` 下的 button / badge / card / dialog / input / resizable / skeleton 全部由 CLI 重装为 Base UI 版本，项目不再直接依赖 `@radix-ui/*`。以后新增基础组件走 `bunx --bun shadcn@latest add <name>` 拿到的默认就是 Base UI 变体，不必再在 Radix 与 Base UI 之间取舍。
### Added

## [0.1.15] - 2026-10-20

### Added
- 新增「排队」：智能体还在生成时按 Enter 发送的消息不再被丢弃（此前会静默吞掉，界面却在提示"发送将排队"）。排队消息显示在输入框上方，可随时撤回；当前这一轮结束后按顺序自动发送。
- 新增「插队」：生成中输入框提供插队按钮，中断当前生成并立即发送新消息，之前排队的消息保持原位、随后继续。
- 新增权限与提问的独立弹窗（`InteractionPanel`）：这两类请求会阻塞当前这一轮，因此不再藏在工具列表里，而是单独弹出并明确提示"智能体正在等待你的选择"。弹窗是非模态的——输入框仍然可用，直接发一条新消息就等于拒绝当前请求并继续。
### Fixed
- 修复生成中按 Enter 发送的消息被完全丢弃的问题：发送库在有消息在途时会把 `send()` 变成空操作，提示词根本没进到应用层。现在生成中（或发送尚未落定）的提示词会进入队列，界面提示与实际行为一致。
- 修复用户停止生成后待确认的权限卡/提问仍然挂着的问题：停止会一并拒绝这些请求，卡片立即作废，智能体不再空等。
- 修复待处理权限/提问的轮询每 1.5 秒重建一次列表、把用户正在填的表单重置掉的问题：现在只在集合真的变化时才写 store。
- 修复输入框里刚打好的字会凭空消失的问题：发送库把输入状态放在「线程作用域」里，而应用恢复会话时会重建这个作用域，用户刚打的字会跟着一起没了（慢机器上尤其明显）。现在输入框会自己留一份底稿，被重建时放回去；用户自己清空的不受影响。
- 修复 resume 一失败就把线程标记为失效的问题：Agent 还在启动或连接抖动时 resume 会失败，但会话其实还在。现在只有 Agent 明确说这个会话不存在（`Invalid params` / `unknown session`）才会把线程标记为失效；瞬时失败不再把线程变成只读历史——失效线程解析不出任何会话，下一条消息会被静默丢弃。
- 修复发送失败时用户输入的提示词凭空消失的问题：提示词在发送开始时就会从输入框清空，如果这一轮没能开始（会话解析失败或被中止），现在会把它放回输入框；普通失败仍然保留在对话里并附上错误说明。
- 修复 Electron E2E 在 CI runner 上失败的问题：渲染最重的 sequence / flowchart 图表在较慢的 runner 上超出 20 秒的等待预算（本地整条用例约 6.7 秒）。等待预算与单用例预算同步放宽到能覆盖慢机器。
### Changed
- CI 的 E2E 作业现在上传 Playwright 报告与 trace 产物：此前失败时只有一句「哪个 locator 超时」，无法定位。
- Electron E2E 的图表用例先等用户自己的消息出现、再等图表：失败时能区分「发送失败」和「图表没渲染」。
- 消息与会话由智能体负责：重启后应用会重新挂接智能体会话并回放它自己的历史，本地线程缓存只用于首帧快速显示，不再充当事实源。
### Added

## [0.1.14] - 2026-10-20

### Fixed
- 修复 `bun run dev:desktop` 在依赖变更后彻底起不来的问题：Vite 报告 ready 后仍会在后台预打包依赖，期间不响应请求，而启动器只等 15 秒就放弃并杀掉 Vite —— 预打包被打断、缓存永远写不出来，于是每次启动都超时。实测一次完整预打包约 45 秒（470 个依赖条目）。现在等待预算覆盖一次冷预打包，等待期间给出进度提示，超时信息也说明原因。
- 修复 Codex 明明已在本地登录、界面却提示「本地暂无可用登录态」的问题：应用独占的 `CODEX_HOME` 之前只在副本缺失时从 `~/.codex` 复制一次登录态，用户之后在 Codex 里重新登录（或令牌刷新）就不会同步到副本，Codex 一直拿着过期令牌。现在源文件更新时按 mtime 原子刷新副本；应用内自己登录产生的副本更新则不会被旧的用户文件覆盖。用户的 `~/.codex` 依旧只读。
- 修复启动预热与首次发送并发时重复创建会话的问题：Agent 冷启动期间两条路径会同时发起 `session/new`，导致 Agent 侧留下一个孤儿会话。现在同一智能体共享同一个在途创建请求，强制新建（`force`）仍然独立发起。
- 修复聊天右侧预览栏在长对话下重复扫描导致的卡顿：消息文本改为单遍提取、纯函数派生条目（原实现用 `indexOf` 在 `map` 内查下标并把每条正文读两遍），结构变更与字符流式分别按 150ms / 600ms 节流。
- 修复待处理授权在空闲时仍以 1.5 秒频率轮询网关的问题：改为有待处理请求时 1.5 秒、空闲时 6 秒（SSE 已经是实时通道，轮询只负责重连后的兜底）。
- 修复会话日志清理后仍保留文件标记、导致常驻 Host 下集合持续增长的问题：删除文件时一并移除标记。
- 修复结束响应的本轮累计 tokens 覆盖上下文占用的问题：独立保存 usage_update 的窗口/会话费用与 prompt 响应的累计用量，普通发送和断线恢复采用相同逻辑；缺少上下文数据时明确显示未提供。
- 修复工具调用插入或思考块出现时正文运行时位置变化、导致已输出阶段文本重新播放打字机的问题：按消息与文本块身份保留流式游标，文本不变保持显示，前缀相同仅追加新增后缀。
- 修复 OpenCode 2 延迟工具目录下 studio-ui 已挂载但模型误报不可用的问题：MCP 握手提供工具发现说明，OpenCode 首轮兼容上下文引导通过 execute/search 查找真实工具签名；不覆盖用户已有配置。
- 修复导入的外部会话因本地线程为空而从侧栏消失的问题：导入引用指向的是 Agent 侧尚未加载的历史，空线程不能作为隐藏它的依据（此前被更早的断言失败掩盖）。
- 修复能力面板开关缺少无障碍名称的问题：开关改用 beUI 的 Switch 组件（`ariaLabel` 属性），此前 `aria-label` 会被组件丢弃，屏幕阅读器读不到开关名称。
- 修复两处发布门禁 flaky：mermaid 图表用例在并行负载下超时、离线 registry 用例在子进程启动稍慢时误判失败；两者都改为等待真实条件而不是假设时序。修复后单测连续三轮全绿。

### Added
- 新增「MCP 与技能」面板（智能体菜单 → MCP 与技能）：列出当前内置 MCP 服务、它暴露的 6 个工具与内置技能，显示服务地址、Agent 声明的 MCP 能力（HTTP / stdio）以及每一项的开关状态，并可逐项开关。工具开关立即生效：被关闭的工具会从 MCP 的 `tools/list` 中移除，智能体无法再调用；技能开关对技能目录立即生效，并在智能体下次连接时不再进入它的资源快照。
- 新增 `/api/universal/capabilities` 接口：读取当前 MCP 工具 / 技能清单与开关状态，以及切换单个工具或技能的开关。
- 新增「同步本机登录态并重连」：Codex 的认证弹窗里可以直接把本机 `~/.codex` 的登录态同步进应用独占的 CODEX_HOME 并重连，不必再走一次 authenticate。

### Changed
- CI 与 Release 门禁改用 `bun run typecheck`：此前只跑 `tsc --noEmit`，`desktop/` 与 `shared/` 目录从未进入类型检查。单测门禁也从只跑 `tests/universal` 扩到整个 `tests/`（补上 acp-client 集成、代理与桌面策略套件）。CI 新增独立的 Electron E2E 作业（桌面壳此前没有任何流水线覆盖）。
- 内置 studio-ui 工具的名称、说明与简介收敛到单一来源（`server/universal/studio-tools.ts`），MCP 服务与能力面板共用同一份描述，避免两处漂移。
- 移除内联审批下线后已无调用方的 `matchPermToToolCalls` 及其断言；所有授权统一由交互坞处理。

## [0.1.13] - 2026-10-19

### Fixed
- 修复 Linux/macOS 上解析 Windows shell 路径时误判 PowerShell 类型的问题，统一支持两种路径分隔符；补充跨平台回归测试。

### Changed
- 包含下方 v0.1.12 的全部更新。v0.1.12 因跨平台测试失败已停止发布，用户可直接从 v0.1.11 升级到本版本。
### Added

## [0.1.12] - 2026-10-19

### Fixed
- 修复安装版首次启动时 token 提前创建新配置目录、导致旧 agents 等配置未被迁移的问题；读取磁盘 token 前先迁移应用目录。
- 增强断线恢复能力：SSE 断流后的自动重试从 2 次（约 3 秒）提高到 4 次（1/2/4/8 秒，约 15 秒），足以跨过 Host/网关重启；服务端已接受该轮时重试走 `GET /chat/:turnId/follow` 续流，仍在运行的一轮会被接回而不是重发 prompt。若重启确实打断了这一轮，会明确显示「本轮被网关重启中断（prompt 未重发，请重试）」，不再是笼统的 `network error`；`unknown or expired turn` 也会给出「服务端已没有这一轮」的提示。
- 修复恢复的线程指向已失效会话时首条消息直接失败 `Invalid params: unknown session`：chat 路由现在识别 ACP -32602 的会话失效，先用 `session/resume` 接回（保住上下文），不行再新建会话并在同一轮重试一次；客户端从第二个 `start` 帧拿到新 session id，用户消息不丢、也不会重复计费。
- 修复只有余额、没有限额窗口的配额（DeepSeek 账户）在顶部智能体 chip 上完全不显示：现在显示 `¥12.34` 形式的余额徽标；限额环和短计划名仍优先展示。配额数据本身一直存在（面板里的卡片能显示），只是 chip 之前只认窗口/计划名。
- 修复 Agent 冷启动时首轮只显示「等待响应…」：未连接时首轮提示改为「正在启动 Agent…（首次或升级后可能较慢）」，对应 `bunx @deepseek-ai/dsh@latest` 首次解析与启动的实际耗时。
- 修复 DeepSeek 轮次因缺少 API Key 失败时只抛原始英文错误：现在识别 `no API key for provider route`，在错误气泡里直接给出两条可操作路径（切到 **DeepSeek Account** 模型分组，或配置 `DEEPSEEK_API_KEY`），并说明这是 DSH 的 `deepseek-official` 路由缺凭据，而不是客户端没有读取本地配置。
- 修复取消后立刻重发导致 prompt 互斥锁失效：`session/cancel` 只是通知，被取消 turn 的 `finally` 会释放**下一个** turn 刚拿到的锁，使同一会话出现并发 prompt（409 保护形同虚设）。改为带租约令牌的 `PromptLock`：旧 turn 只能释放自己的租约，取消时按抢占处理；Agent 进程退出时重置全部租约，崩溃后不会留下永久 409 的会话。
- 修复 per-session 内存只增不减：`sessionCommands` / `childUpdates`（每子会话最多 200 条 update）/ `childStates` / `childParents` / `releasedTerminals` 原先只在进程断开时清理，长跑 Host 下随会话数持续增长。现由 `SessionState` 单一所有者持有，`session/close`、`session/delete` 时连同子智能体会话一起回收。
- 修复关闭窗口时仍弹「仍有任务在运行」阻断框：常驻模式下关窗不再等于退出，改为由 `window-all-closed` 的 active-work 巡检决定缩到托盘还是正常退出；显式「退出」与安装更新仍保留原确认。
- 修复渲染端 console 事件在 Electron ≥35 下取不到内容：`console-message` 第二参数已从 `level` 变为 `details` 对象，崩溃报告里的 error 级日志因此一直为空；两种签名都兼容。
- 修复 `desktop/host.ts` 与 `desktop/main.ts` 在 Electron 44 类型下的两处编译错误，桌面端自此纳入类型检查。
- 修复发行版点击「新会话」/「点击加载模型」时 `e.trim is not a function` 崩溃：新会话按钮把 React 点击事件当作 `targetCwd` 传入 `setWorkspace`，现已在 UI 接线、hook 入口与路径工具三层做类型收口。
- 修复跨智能体会话串绑：切换 Agent 时清空上一 Agent 的 live session/messages，并丢弃 `session/new`、`resume`、`fork`、模型发现等迟到结果；历史线程按 Agent 隔离恢复。
- 修复失效会话把 UI 卡在历史视图：resume 失败后清除 live `sessionId`（历史记录仍保留），「点击加载模型」会强制新建会话并载入模型；无效/过期 session id 不再被裸绑定，重复失败会保留 stale 标记。
### Changed
- 补齐 AutumnFlow 更名：Electron preload 桥接与前端调用统一为 `window.autumnflow`，同步更新安装/卸载侧边栏位图、安装脚本注释和仓库规则中的旧品牌、配置路径。
- 内部拆分（对外行为不变）：`UniversalAgentConnection` 拆成四个单一职责模块——`AcpTransport`（进程 / NDJSON 流 / initialize / 退出）、`SessionService`（new/load/resume/fork/list/close/delete 与会话元数据回收）、`PromptTurn`（prompt 租约、取消、首轮兼容块）、`SessionState`（per-session 内存的唯一回收点），facade 从 1005 行降到约 620 行，只保留 permission / fs / terminal / subagent / quota 语义与广播，HTTP 路由与对外 API 完全不变。桌面端同时纳入类型检查：新增 `tsconfig.desktop.json` 与 `bun run typecheck`，Electron 主进程/preload/host 与 server/shared 一起过 `tsc`。
- 全面更名：应用目录改为 `~/.autumnflow`。首次启动会把旧 `~/.acp-studio`（agents、`.gateway-token`、journal、trash、codex-home）复制到新目录，并把旧 `~/.acp-client/`（AGENTS.md、skills、mcp.json）复制到 `~/.autumnflow/resources`；旧目录只读保留、不再写入；Electron userData 同步迁移到 `%APPDATA%\autumnflow`，主题的 localStorage key 迁移到 `autumnflow_theme_v1`。`appId` 改为 `com.autumnflow.app`（注意：已有安装会被视为新应用，自动更新不会从旧安装接续）。GitHub 链接、菜单、日志与 ACP `clientInfo` 统一为 AutumnFlow；路径类环境变量统一为 `AUTUMNFLOW_HOME` / `AUTUMNFLOW_CODEX_HOME` / `AUTUMNFLOW_RESOURCES_DIR` / `AUTUMNFLOW_SKILLS_DIR`（旧名不再读取）。
- Codex 默认使用应用独占的 `CODEX_HOME`（默认 `~/.autumnflow/codex-home`，可用 `AUTUMNFLOW_CODEX_HOME` 或 `AUTUMNFLOW_HOME` 覆盖，不写死机器路径）：首次连接从用户 `~/.codex` 复制 `auth.json` 与 `config.toml`，并合并 `[features] code_mode = true` 后启动；不再写入全局 `~/.codex`。复制或创建失败时自动回退用户目录并告警，不影响 Codex 可用性。
- 升级 `@yitom/acp-client` 到 0.1.14：Codex 隔离 home 改为复用 SDK 的 `provisionCodexCodeModeHome`，并新增会话级 code mode 的 wire 测试（mock Agent 声明 `_meta.toolsMode` 时收到 `ptc`，未声明时不发）。注意 0.1.14 的 `preserveMcpOnRetry`：agent 拒绝 `mcpServers`（例如 stdio 条目缺 `env`）时不再静默降级为无 MCP 会话，而是让 `session/new` 直接失败（`ACP_PROTOCOL_ERROR`）。
### Added
- 会话级 Code mode（PTC）：智能体面板新增 `Code mode` 开关，仅在 Agent 的 `initialize` 声明 `agentCapabilities._meta.toolsMode` 时显示；开关按线程持久化。开启后新建/恢复会话会带上 `_meta.toolsMode = 'ptc'`，Agent 只下发 `run_code`，并把该会话的全部工具（含 studio-ui MCP）渲染成 `tools.<name>()`。未声明的运行时（codex/claude/opencode/agy）忽略该请求——OpenCode 的 code mode 本来就由 MCP 目录驱动，无需开关。
- DeepSeek 凭据面板：智能体面板新增「DeepSeek 凭据」入口。可在应用内把 `DEEPSEEK_API_KEY` 写入 DSH 的 user-env（`$DSH_HOME/.env`，原子写入、保留其它变量与注释、写前备份 `.env.bak`、不回显密钥），保存后点「重连」让新的 `dsh` 进程读取；重连在有运行中对话时拒绝（409）。面板同时给出「改用 DeepSeek Account 模型分组」和 `dsh --profile web` 设置页两条替代路径。
- DeepSeek 账户额度：配额卡片可以显示 DSH 登录账户的余额与身份（邮箱/昵称）。优先读取 `dsh` 自己维护的平台登录凭据（`$DSH_HOME/.credentials.yaml`，只读、不写、不记日志）查询平台钱包，其次用 `DEEPSEEK_API_KEY` 查官方 `/user/balance`；DeepSeek 没有公开的速率窗口，因此只展示余额，不伪造 5h/周额度。
- 后台常驻（混合策略）：关闭最后一个窗口时，若仍有运行中的 turn / 终端 / 待确认权限 / 子任务，则缩到托盘继续跑（首个窗口关闭时提示一次）；任务全部结束发系统通知；空闲 30 分钟自动退出（托盘菜单可改 5/15/60 分钟或永不）；双击托盘、托盘菜单、第二实例启动都会重新创建窗口并自动 `GET /chat/:turnId/follow` 接回仍在跑的那一轮。
- 后端崩溃自动恢复：Host 异常退出时按 1s/3s/8s 退避重启（最多 3 次），成功后重载窗口，稳定 1 分钟后重置预算；托盘常驻期间恢复失败会结束常驻并报错，不再出现「图标还在、后端已死」。
- 会话列表与顶栏显示人类可读的会话名称：优先使用 Agent `session/list` / `session_info_update` 提供的标题，回退到首条用户消息生成的标题；不再把裸 session id 当作会话名展示（id 仅保留在悬停提示与检索中）。
- 空会话自动收敛：已知无用户/助手内容的空会话立即从列表隐藏，并在闲置后 best-effort 删除；另每分钟对 Agent 侧默认标题且超过 5 分钟未活动的空会话做一次保守清理，保留当前会话、已有内容和自定义标题。
- 多终端浮动窗口：每个窗口独立 xterm + PTY/WebSocket，可同时开多个 shell；标题栏「+」新建窗口、点击置顶、窗口位置分别持久化，关闭单个窗口不影响其他终端。
- 终端 shell 自动探测：优先用户本机的 PowerShell 7 (`pwsh.exe`)，再回落 Windows PowerShell、`%COMSPEC%`/cmd、`$SHELL`/常见 POSIX shell；支持 `ACP_TERMINAL_SHELL` 显式覆盖，状态接口与终端标题显示实际 shell（例如 PowerShell 7+），不再硬编码 PowerShell 5。
- 模型目录冷启动缓存：按 Agent 持久化上一次 `models` / `configOptions`（含 OpenCode 的 100+ 模型选项），启动或切换 Agent 时先立即恢复模型选择器，再由新的 `session/new` 后台刷新；避免每次重启都要等 OpenCode 冷启动数秒才看到 OpenCode Go 模型。
- Turn 幂等与断线续传：客户端为每次发送生成 `turnId`，服务端 turn ledger 只接受一次 prompt；SSE 断线后客户端带同一 `turnId` 与 `afterSeq` 续流，服务端按序号补发缺失事件，不再重复工具调用/计费/副作用；新增 `GET /chat/:turnId/follow`。
- 流式 UI 按动画帧合并：文本与思考 chunk 先进入 `FrameBatcher`，每帧最多提交一次 store patch；工具卡/图片/终态前强制 flush，保持内容与事件顺序。
- Electron IPC 边界加厚：所有 native IPC 都校验发送窗口、主 frame 与 `senderFrame.url` 的 origin，只允许应用自己的页面调用。
- 有界崩溃诊断：主进程/渲染进程/子进程异常与启动失败写入 `userData/logs/crashes/crash-*.log`，包含版本、平台、错误与最近 error 级渲染日志，最多保留 10 份；不阻塞启动或退出。
- 独立 Gateway Host 进程：Electron 主进程只保留窗口、协议、更新和生命周期，网关、MCP UI、PTY WebSocket 与 Agent 桥接移到 `ELECTRON_RUN_AS_NODE` 的 `host.cjs` 子进程；主进程等待 ready、收集 stderr、异常退出写崩溃报告；退出时先向 Host 发 shutdown 再退出，文件删除通过 IPC 回到 Electron `shell.trashItem` 以保留系统回收站。
- 持久化 Turn Journal：每个 turn 写入 `~/.acp-studio/journal/<agent>/<turn>.jsonl`（meta + seq 事件 + finish），Host 重启后按 turnId 恢复；未写完的 turn 恢复为一次明确的 interrupted 错误，绝不重新发 prompt；完成/错误 turn 可直接重放，最多保留 7 天/500 个 turn，退出前强制 flush。
- 退出/更新保护：新增 `GET /api/universal/active-work`，汇总运行中的 turn、PTY、待确认 permission/elicitation 和子任务；关闭最后一个窗口、普通退出和安装更新前弹原生确认，取消则保留窗口/取消安装；Host 不可达时退出不阻塞、更新则取消并报错。
- 桌面 HttpOnly 会话：Gateway Host 在 HTML 响应上设置 `acp_gateway_session`（HttpOnly、SameSite=Strict），生产渲染端不再向 preload 索取 token，HTTP 与 PTY WebSocket 均使用 Cookie；Cookie 请求额外校验同源 Origin/Sec-Fetch-Site，跨回环端口页面不能借用会话。开发外部网关与远端网关仍走 Bearer token。
- 类型化 SSE 边界：新增闭合 `AppEvent` 联合与 `normalizeAppEvent`；`start/update/done/error/permission/elicitation/activity` 走显式分支，未知事件保留 raw 并记录日志，不再静默落入字符串分支；补充快照/重放消费者测试。
- 刷新/多窗口续传：thread 持久化 `activeTurn {turnId,lastSeq,persistedSeq,status,assistantId}`，流式期间每 1.5 秒冻结消息；启动时自动 `GET /chat/:turnId/follow` 从已持久化 seq 续接，不重新 prompt。SSE 重连在服务端已接受 turn 后改用 GET follow；snapshot/follow 增加 `firstSeq/lastSeq/fromSeq/resetRequired/resetReason`，gap/ahead 发送 reset 并重建气泡；干净 EOF 无 `done` 视为 interrupted/重试，不再静默当成功。

## [0.1.11] - 2026-10-18

### Added
- 官方 ACP SDK 与协议深度对齐：引入 Ajv 强校验官方 @agentclientprotocol/sdk Schema，严格支持 Session Artifacts（Plan、Compaction、SessionMessage 等）
- 人机协同（Human-in-the-Loop）问询与授权生命周期：全面支持官方 Elicitation 协议（Form 与 URL 模式），加固 Permission 授权响应归一化
- 解决 OpenCode 在 ACP 模式下的问询中断：自动注入智能兼容指引与工作区配置，以无缝承接富交互决策卡
- 交互式 PTY 终端认证：实现基于官方 AuthMethodTerminal 规范的专用 PTY 认证终端组件 AcpAuthTerminal
- 主题感知图表与思维导图交互折叠：彻底清除图表硬编码颜色，增加 Mermaid/SVG 导图节点折叠/展开交互与键盘无障碍支持

## [0.1.10] - 2026-10-17

### Added
- 全面集成 beUI 智能体交互系统（Agent Activity & Motion）：引入成熟组件库的 `AgentActivity`、`ReasoningText`、`ThinkingShimmer` 与 ASCII/Braille 动态加载器，将思考链（Thinking Trace）、阶段推进记录（Progress Trace）与工具执行流合流为紧凑自适应高密度容器。
- 深度思考流式直出：思考过程模块默认展开，接入 `AcpStandaloneMarkdown` 实时流式渲染深度推理文本；视口高度自动贴合实际内容动态延展，彻底消除空白黑洞与高度截断。
- 动态模型目录与配额探针：支持通过本地 agy hub 真实动态探测语言服务配额，支持 Claude 3.5/3.7/Opus、Gemini 2.5/Gemini 4、OpenAI Codex 等真实模型并实时展示剩余比例及重置时间，告别硬编码。
- 品牌全新升级 AutumnFlow（秋水）：引入结合现代工业玻璃金属质感与东方水墨意境的流体光刃（Fluid Light Blades）全套高精桌面图标。
- 应用会话历史使用独立引用索引，只显示本应用创建或主动导入的主会话；支持手动导入外部历史，正文仍由原 Agent 保存。
- 已识别的子智能体会话收纳到顶部“子任务”入口，支持只读查看及快速返回主会话，保留主会话流式输出和未发送草稿。
- 补齐五种结构化图表的明暗主题、缩放、全屏、复制与 SVG 下载端到端矩阵；增加 Mermaid 流程图、时序图和状态图的真实渲染、预览交互、多图隔离及语法错误恢复验证。
### Fixed
- 根治流式输出气泡抖动：助手消息气泡容器解绑 Framer Motion `layout="size"` 弹簧物理位移干涉，交由浏览器原生 Blink 排版引擎单向自然展开，彻底消灭吐字时的高频微震与微卡顿。
- 根治文字闪烁与突变：彻底清除所有前端模拟伪造文案与定时器轮播循环，状态文案 100% 严格绑定 ACP 协议后端真实事件；修复 Shimmer 渐变色阶在暗黑模式下的遮罩断裂。
- 重构架构拓扑图连线：彻底重构 `EditorialDiagramCard` 架构图走线算法，改用中轴中线对齐与端点贝塞尔曲线精确定位，增加节点半透明背景衬底与高对比度边框，解决多层跨节点连线交叉与标签遮挡。
- 单轮上下文 Token 消耗与缓存命中率口径标准化：避免将历史累计生命周期 Token 误作单轮增量导致上下文占用虚高，真实展示提示词增量与缓存命中率。
- 修复侧栏项目图标容器宽度不足导致图标与项目名称重叠的问题。
- 开发与正式版隔离默认网关、MCP 端口及桌面实例目录；端口占用明确报错，避免误结束其他实例，并报告页面或网关加载失败。
- 修复 Windows 开发启动窗口被隐藏、退出后 Vite 遗留占用端口，以及后台服务额外弹出黑色控制台的问题。
- 修复结构化图表全屏被聊天区域层叠上下文限制、退出按钮遭顶栏遮挡的问题；全屏挂载到页面根部，支持 Esc 退出及焦点恢复。

## [0.1.9] - 2026-10-16

### Fixed
- 修复首次建会话导致当前消息丢失；真实 Electron E2E 使用实际 studio-ui MCP 返回验证决策与表单回传，并自动构建、隔离运行与保存失败 trace。
### Added
- 接入 acp-client 0.1.9 应用资源接口，支持 `~/.acp-client/` 的规则、附加指令、Skills 与局部 MCP 配置；按连接隔离快照，原生桥版本门与兼容交付可诊断，正常断开清理。
- 正文内嵌生成式 UI 与流式占位符：支持在 AI 回答正文中通过流式隐藏锚点无缝混排矢量图表（流程图/时序图/架构图）、交互卡片（决策/清单/指标）与 React 沙箱；流式期间呈现 BeUI 动效与骨架屏，后端 MCP 返回后原位无缝挂载。
- 真实 Electron 端到端闭环测试矩阵：全量覆盖 Flow 1–Flow 9，真实拉起 Electron 实例验证出版级矢量图表缩放与导出、交互卡片选择、表单参数回传、React 沙箱原型热更新、流式占位过渡与 DOM 纵向坐标混排顺序。

## [0.1.8] - 2026-10-14

### Added
- 过程与最终结论智能分离（Partition Turn Content）：智能体执行期间的中间进度、思考过程、工具调用与最终交付结论物理分离；单轮结束后中间过程自动收拢折叠进抽屉，卡片最底部直观呈现按时间序排列的最终结论。
- 精准复制最终结论：单轮卡片复制按钮精确提取最终成果结论，自动剔除冗长的过程流与调试日志。
- BeUI / Beautiful UI 动效思考加载器：引入全套现代 BeUI 动效加载器（ascii-braille / dot-matrix / morph / comet 等），取代单调静态思考指示。
- VSCode 风格代码变更审查面板（TurnDiffViewer）：全面替代零散的系统药丸，展示文件增删行数统计（+N -M）、语言类型徽标与就地展开代码 Diff，超出 3 个文件弹性折叠。
### Fixed
- 连续系统操作（System Activities）聚拢折叠：连续多个 [fs_write]、[terminal] 等系统事件自动合并为 28px 单行动态折叠胶囊（如“系统记录 · N 项操作 (最新: ...) ▾”），彻底消灭垂直堆叠十几行霸屏推挤正文的问题。
- 规范全仓换行符：增加根目录 `.gitattributes` 强制源码与计划文件保持 LF 换行，从源头杜绝 Windows CRLF 导致 AI 智能体行匹配失败进而中断会话的隐患。
- 智能体上下文失步诊断与自愈引导：捕获并识别由于工具异常遗漏回包导致的“No tool output found for function call”，提供直观诊断说明与新建会话恢复引导。

## [0.1.7] - 2026-10-14

### Added
- 实时接入 Antigravity 本地语言服务配额探针：动态探测本地 `language_server` 监听端口与 CSRF 凭证，实时获取真实 Gemini 模型（5小时/周限额）与第三方 Claude/GPT 模型的剩余百分比及准确重置时间，彻底消除原先 100% 假数据。
- 完整接入 OpenAI Codex 配额显示：统一 `runtimeId` 映射规范，支持在顶栏状态面板实时查看 ChatGPT 账号、5小时限额、周限额以及余额 Credits。
- 本轮改动文件查看器（TurnDiffViewer）：会话每轮执行完毕后自动汇总改动文件胶囊（新增/修改/删除），支持点击直接展开内嵌逐行 Diff 视图或在编辑器中打开。
### Performance
- 极致流式渲染降载与去重：为消息滚动器（MessageScroller）增加 150ms 防抖合并与用户消息浅比较 bailout，在 AI 流式输出期间完全避免滚动轨与父级元素频繁重排重绘。
- 移除流式块 `filter: blur(3px)` 高开销 GPU 模糊滤镜，改用硬件加速透明度过渡；流式期间延迟全文 Citations 正则解析，彻底消除打字机输出卡顿与掉帧。
### Fixed
- 移除首包到达前思考状态胶囊（ThinkingStateCapsule）中硬编码的 4 条虚构模拟步骤，重构为真实经过时间计时的极简呼吸态。
- 桌面安装包构建与字体精简：KaTeX 样式表收敛至仅引用 WOFF2，避免重复携带旧版字体文件；优化原生终端依赖与发布目录结构。

## [0.1.6] - 2026-10-14

### Added
- 前端性能瘦身：无图聊天首屏 JS 原始体积从 6.81 MB 降到 1.38 MB（减少约 80%）；Mermaid 各类图表与布局引擎动态分包，弹窗和终端首次打开时才挂载，关闭后保留组件状态与终端实例。
- 智能体架构深度解耦：通用 Agent 终端管理、额度获取与进程生命周期收归上游 @yitom/acp-client（升级至 ^0.1.7），本地 AgentConnection.ts 从 1663 行精简至 600 余行，按职责抽离 fs-guard、interaction 与 platform/spawn 模块。
- 消除 Antigravity 智能体启动伪错误红字：上游桥接组件 @yitom/agy-acp-map（升级至 0.1.23）将 routine trace 日志默认静默，仅在真实致命异常时输出 stderr，彻底杜绝控制台全红误报。
- Mermaid 保留各类图表与布局引擎的动态分包，避免约 5 MB 的合并包进入无图聊天首屏；弹窗和终端首次打开时才挂载，随后保留组件状态与终端会话。
- 桌面安装包改用独立的精简发布目录：保留完整前端编译资源（含 Mermaid、Markdown、数学公式和代码高亮），避免重复携带前端 npm 原始包；原生终端只收当前平台/架构的运行文件，剔除 source map、PDB、测试文件，保留第三方许可证汇总；Electron locales 保留中英文。
### Fixed
- 静态带哈希资源使用长期 immutable 缓存，HTML 与普通资源保留更新验证，并支持 ETag / Last-Modified 的 304 响应；版本查询缓存未命中时改为后台异步刷新，同包并发查询合并，避免同步 npm 查询阻塞事件循环。
- 图片和 Mermaid 灯箱改用非 passive 滚轮监听与 Pointer Capture：阻止缩放时背景滚动，拖出画布松开、取消、失焦均正确收尾；支持单指触屏和方向键平移，补齐焦点循环与关闭后焦点恢复，并避免父组件刷新中断拖拽；灯箱通过 Portal 挂到 body，避免聊天容器裁剪或盖住全屏工具栏。
- 额度文本解析改用浏览器纯函数模块，避免聊天组件导入 Node SDK 的文件系统/子进程入口导致 Vite 生产构建失败；保持原 SDK 解析结果一致。

## [0.1.5] - 2026-10-13

### Added
- 底部状态栏 VSCode 式远程角标：左下 `>< 本机/WSL:xx/远端host`，点开切环境（本机/WSL 发行版 + 最近 WSL 目录/远端网关设置/回到本地）；WSL 发行版来自网关 `wsl -l -q`（5 分钟缓存）；distro 解析抽零依赖单模块，终端徽标同源
- WSL 原生真环境一键打通：支持一键在目标 WSL 发行版内拉起/直连原生 Headless 网关，默认端口升级为高位专属 13005（避开 3000~3999 常用端口冲突）；自动平滑迁移
- WSL 纯 Linux 原生工作区：新建会话与默认目录自动解析为纯 Linux 路径（如 `~`、`/home/...`），彻底杜绝 `/mnt/...` 跨系统挂载与性能惩罚
- WSL 进程环境隔离与加速：严格剔除 Windows PATH 挂载盘污染，优先调度 Linux 原生 `bunx`，解决 Codex Agent 会话建立慢与 npm 远程拉包卡死问题（会话初始化降至 450ms）
- 内置工作区目录选择器：支持在 WSL Linux 与 Windows 之间无缝浏览与选取目录，支持新建目录、面包屑跳转与键盘导航
- 工作台流畅 P0：目录悬停 250ms 后台预取一层（命中省一次 RTT）；git status 进行中再调只排队、跑完补一次（watch 风暴不叠请求）；保存加 saving 中态（并发保存合并，失败/冲突必清态）
- 工作台流畅 P1：`/api/universal/search` 内容搜索（rg --json 优先、无则 walk，`engine` 明示；WSL 经 wsl.exe），文件树搜索条（防抖/过期丢弃，点结果打开并跳行）；顶栏网关健康点（30s 轮询 + 切窗即查，点进网关设置）
- 终端抽屉藏而不杀：关闭只 `display:none` 隐藏，xterm/WS/shell 跨开关保留，重开零重建（兼修二次打开白屏）；右上 X 只隐藏，新增电源按钮才真正结束 PTY 会话
- 工具卡片“终端打开”携带执行 cwd：无则回落当前工作区；与现存活会话不同目录时仅提示、不悄悄杀 shell
- PTY 断线续接：WS 断后 shell 保留 3 分钟，同 id 重连即续接原会话（刷新/闪断不丢状态），到期无续接才杀；重影接管自动关旧端
- 远端网关：设置 → 网关可填自定义基址（WSL 内 / SSH 远端的网关），HTTP/WS 全链路跟随、令牌按基址隔离、切基址自动重载；非回环 http 明示嗅探风险

## [0.1.4] - 2026-10-12

### Added
- 输入框工具栏精简：只保留模型与思考等级，附件、/ 命令、权限（Auto review）、模式、Fast mode、模型库收进“更多”弹层；按容器宽度自适应收缩；聊天栏最小宽度 360px
- 顶栏精简：智能体、连接状态、pid、认证收进左上角状态胶囊（点开查看详情、切换智能体、连接 / 认证 / 退出）；顶栏单行不换行，窄宽度下变更 / 终端 / 通道 / 工作区收进“…”菜单
### Fixed
- 文件树悬停抖动与“ResizeObserver loop completed…”错误提示：文件树按内容区（不含内边距）取整测量、RAF 合并去重，容器隔离布局，滚动条槽位固定；该良性错误不再弹出提示（仍记录到控制台）
- 输入框打字时布局抖动：输入框 2–8 行内按整行增长、超出内部滚动；聊天区滚动条槽位固定；贴底跟随对尺寸变化去重
- Windows 桌面快捷方式与 exe 显示默认 Electron 图标：此前关闭了 signAndEditExecutable，导致图标未写入 exe；现在嵌入完整多尺寸 ico（16–256），并补齐 macOS icns、Linux 16–512 图标、网页 favicon/manifest

## [0.1.3] - 2026-10-12

### Added
- 斜杠命令：无命令时显示“该智能体暂未提供命令”；命令名支持 `:` `.` 等字符；显示参数提示（ACP input.hint）；生成中可浏览（回车只填入不发送）；内置本地命令 /clear /mode /help（标注“本地”，不发给智能体）
- 工作台可拖拽分栏（侧栏/文件树/编辑器/聊天），布局自动持久化，Ctrl+B / Ctrl+Shift+E 折叠同步
- 文件树或系统文件拖入输入框：工作区内文件/文件夹转为 @ 引用（文件夹最多 20 个文件），外部文件按大小限制作为附件；@ 引用显示为可删除的标签
- 只读 Jupyter Notebook (.ipynb) 查看器：Shiki 高亮、Markdown 单元、文本/图片/错误输出，HTML 输出在沙箱 iframe 中渲染，大文件分批挂载
- Markdown 文件所见即所得模式（Milkdown，按需加载，默认源码），保存时保留未改动块的原始格式
- 聊天中的数学公式渲染（KaTeX，按需加载）、历史回放显示用户图片、流式输出中未闭合代码块正常渲染
- **检查更新入口**：应用菜单（macOS“ACP Studio”菜单 / Windows·Linux“帮助”菜单）与标题栏菜单都有“检查更新…”；新增“设置 → 关于与更新”，显示版本、平台、更新状态与下载进度、上次检查时间、“自动检查更新”开关，手动检查无新版时明确提示“已是最新版本”；窗口在后台时发现新版 / 下载完成会发系统通知（点通知打开关于页），前台则在右下角弹出提示；开发版 / 浏览器模式注明不检查更新。
- **原生菜单与命令**：文件（新建窗口、新会话、打开文件夹、最近打开、保存、关闭标签页、在文件管理器中显示、复制路径、设置）、编辑（撤销 / 重做 / 剪切 / 复制 / 粘贴 / 全选）、视图（命令面板、切换侧栏 / 文件树 / 终端 / 深浅色、缩放、全屏）、帮助（检查更新、更新日志、报告问题、关于）。原生菜单、标题栏菜单（Windows / Linux / 浏览器）、命令面板（Ctrl/⌘+Shift+P）与快捷键共用一套命令注册表。
- **多窗口**：“新建窗口”打开独立窗口，每个窗口记住自己的工作区；打开文件夹时用当前窗口；命令行再次启动并带目录参数（如 `acp-studio .`）会在新窗口打开该目录；最近打开的文件夹同步到系统“最近文档”。
- **工作区文件树**（react-arborist）：目录懒加载、虚拟滚动、完整键盘导航、拖拽移动、行内重命名、新建文件 / 文件夹、删除（进系统回收站）、右键“在文件管理器中显示 / 复制路径 / 查看改动对比”；git 状态徽标（M / A / D / U）且包含改动的目录显示圆点；磁盘变化（含智能体写文件）自动刷新。
- **代码编辑器**（CodeMirror 6）：标签页（单击预览为斜体、双击或开始编辑即固定）、未保存圆点、Ctrl/⌘+S 保存、关闭前确认；语法高亮按扩展名懒加载（TS/JS/JSON/Markdown/CSS/HTML/Python/Rust/YAML）；配色全部取自主题变量，切换主题时随整页一起淡入淡出。
- **改动对比**：`@codemirror/merge` 并排 / 统一两种视图（HEAD ↔ 工作区，未改动段落折叠）。
- **智能体修改已打开文件时自动刷新**：无本地改动就直接重载并短暂高亮新增 / 修改的行；有未保存改动则显示冲突条（用磁盘版本 / 覆盖保存 / 对比）。
- 后端文件接口 `/api/universal/fs/*`：`list`（单层）、`read`（含 mtime，2MB 上限、拒绝二进制）、`write`（mtime 乐观锁，冲突返回 409 与磁盘内容，原子替换）、`create`、`rename`、`delete`（回收站）、`watch`（SSE，100ms 合并）。
### Security
- 新文件接口与其余网关接口同样强制令牌；路径一律相对工作区解析并经 realpath 校验，`..`、绝对路径、指向工作区外的软链接都拒绝（列目录时这类软链接不可展开）；不能写 / 改 / 删 `.git` 内的文件，不能删除或重命名工作区根；工作区本身仍不能是文件系统根或系统目录。
- 应用内外链一律交给系统浏览器打开，不再在应用里新开窗口。
### Fixed
- 斜杠命令列表在 session/new、load、resume 之后到达时丢失、切换会话后串用：网关按会话缓存 available_commands_update 并随会话响应返回，前端按会话保存
- CI 中 fs watch SSE 测试偶发失败（读取循环会丢弃已到达的数据块）

## [0.1.2] - 2026-10-12

### Added
- 流式输出体验：在底部时自动跟随新内容（ResizeObserver，80px 阈值），往上翻看时绝不强制滚动，点“回到底部”重新跟随；生成中的回答气泡外有一圈缓慢旋转的细光环与柔光，结束后淡出；新段落轻微淡入，光标改为跟在文字末尾的细竖线；系统开启“减少动态效果”时关闭这些动画。
- 主题切换改为整页一次交叉淡化（View Transitions，统一 180ms / 同一缓动），切换期间关闭元素自身过渡，各部分同时完成、不再卡顿；去掉对所有元素常驻的全局颜色过渡，8 处 `transition-all` 改为只过渡需要的属性；不支持或开启“减少动态效果”时直接切换。
- 开发假数据 `?fixture=stream`：模拟逐字流式输出，便于检查上述效果。
### Fixed
- 自动更新：安装包文件名去掉空格（如 `ACP-Studio-Setup-<版本>.exe`），`latest*.yml` 里的文件名与 GitHub Release 附件一致，否则更新会下载 404。
### Changed
- Windows 安装改为向导：首次安装可选择安装目录（固定为当前用户安装，去掉“为谁安装”选择页；安装器侧边栏 / 页眉换成 ACP Studio 品牌图），创建桌面与开始菜单快捷方式；之后的自动更新仍后台静默安装（`/S`），沿用注册表里记录的安装目录，不再弹向导。
- CI / Release 工作流的 GitHub Actions 升级到 Node 24 版本（checkout v7、upload-artifact v7、download-artifact v8、action-gh-release v3）。

## [0.1.1] - 2026-10-12

### Added
- **自动更新**（类似 VS Code / Zed）：打包版启动 10 秒后及每 4 小时检查 GitHub Releases；发现新版在左下角提示，点“更新”后台差分下载并显示进度，下载完点“重启并更新”静默安装，不点则退出或下次打开时自动装好，不再走安装向导。Windows（NSIS 一键安装）与 Linux AppImage 支持自动安装；macOS（未签名）与 deb 只提示并跳转下载页。
- 界面采用 tweakcn **vercel** 主题，浅色 / 深色 / 黑 / 白四档；对话区单色化（审批提示、徽标去彩色），“未跟踪”徽标改为中性虚线样式。
- 开发模式假数据路由 `?fixture=conversation` / `?fixture=approval`，方便截图与调样式，不进生产构建。
- 发版说明由 CHANGELOG 生成：`bun run release:notes <版本>` 截取对应小节，Release 工作流用它作为 GitHub Release 正文。
- 浏览器模式的网关令牌页与一次性登录链接（`/?token=...`，网关启动时打印）；Electron 经 preload 自动注入令牌。
### Security
- 网关对所有 `/api/universal/*`（含 `terminal/exec`）与 PTY WebSocket 强制访问令牌：不带或带错令牌一律 401，不再因为“没有 Origin 头”放行；Origin / Host 校验保留。
- 删除 `routes.ts` 里“安全模块导入失败就放行”的可选鉴权代码，改为静态导入、失败即拒绝；路由响应不再返回 `Access-Control-Allow-Origin: *`。
- 工作区白名单从“只告警”改为强制：智能体经 ACP `fs/write_text_file` 只能写会话工作区（session cwd + additionalDirectories + `ACP_WORKSPACE_ROOTS`）之内，`..` 与软链接逃逸同样拒绝；文件系统根 / 系统目录不能作为工作区（`workspace/validate` 返回 403，`session/new` 拒绝）。
### Fixed
- Windows CI：测试钩子（关闭桥接、删临时目录）超时从 10s 放宽到 30s，避免发版时偶发超时。
- 浅色主题下 diff 注释颜色对比度不足（改为 `#4b535d`，满足 WCAG AA）。
- 终端工作目录不存在时不再悄悄换成网关当前目录：`terminal/exec` 返回 400 并写明路径（cwd 也必须显式给出），ACP `terminal/create` 把错误回给智能体；终端抽屉显示网关返回的具体原因。
- 打开集成终端时整个界面崩溃进错误页（`You must set the allowProposedApi option`）：xterm 6 下 Unicode11Addon 用到的 `term.unicode` 属于 proposed API，Terminal 补上 `allowProposedApi: true`。
- `bun run test` 全绿：`@yitom/acp-client` 集成测试改为等 `session/update` 通知落地再断言（原先与 prompt 响应赛跑）。
- 测试不再写真实 `~/.acp-studio/agents.json`：全局 setup 把 `ACP_AGENTS_FILE` / `ACP_AGENTS_HOME` / `ACP_GATEWAY_TOKEN` 指向临时目录。
### Changed
- `server/universal/routes.ts`（1000+ 行 if 链）拆成按功能划分的 Hono 子路由 `server/universal/http/*`，请求体用 zod 校验；坏 JSON 或字段类型不对返回 400，不再静默当成 `{}` 继续。其余接口行为不变。
- `@agentclientprotocol/sdk` 升级到 1.8（`^1.8.0`），类型检查与全部测试通过。
### Removed
- 去掉对话区入场（BlurFade）与闪光文字动画；删除未使用的 `ChatArea.tsx`、`UniversalComposer.tsx`。
- 遗留文件 `scripts/stage-my-changes.py`（写死 `D:\` 路径）、空的 `scratch/out.json`、`run-zed-acp.cmd`。
- 未使用的依赖 `@bufbuild/protobuf`；`@yitom/acp-client` 只被测试使用，移到 devDependencies 并锁定 `0.1.2`（不再用 `latest`）。

## [0.1.0] - 2026-10-12

首个公开发版（此前 `package.json` 误标 1.0.0，回正为 0.1.0 起步）。

### Added
- 通用 ACP v1 网关（`server/universal`）：多 agent stdio 管理、
  permission/fs/terminal/elicitation 客户端能力、authStatus 透出、
  fork/providers 透传、load 回放收集、HTTP/SSE 接口。
- ACP Studio Web 工作台：Agents/Sessions 侧边栏、模型库浏览器
  （模型/思考等级/权限选择与发现）、slash 联想、附件（拖拽/粘贴/预览）、
  Markdown 富文本、git 变更查看（前后对照 + 统一 diff）、
  providers 面板、elicitation 表单、权限审批流。
- Hono 网关（Bun/Node 双入口）与 Electron 桌面壳（进程内网关、
  打包配置、GitHub CI/Release 工作流）。
- 前端工程化：zustand 客户端状态、TanStack Query 服务端状态、
  shadcn + Magic UI 组件体系、蓝灰变量主题、集中错误处理
  （error-bus/ErrorBoundary/ErrorToast）。
- 文档：`docs/sdk`（客户端/服务端写法，TS+Rust）、agent 规则
  （版本/ UI 设计/错误处理/状态管理）。
- **真 PTY 交互终端**（`node-pty` + WebSocket）：抽屉打开即探活，可用走
  WS 全双工真 shell（原生回显、`Ctrl+C` 即 SIGINT、job control、vim/ssh
  可用），不可用（Bun dev 网关）回落单次执行并明示；标题栏 `PTY`/`单次`
  徽标、fit 列数同步、预填只打字不回车、断线显式重连；`ACP_GATEWAY=node`
  一键切 Node 网关体验（`dev:desktop` 默认仍是 Bun 网关）。
- **终端 xterm addons**：链接可点、回滚搜索（`Ctrl+F`）、一键导出 `.log`、
  Unicode11 CJK 列宽对齐；`Ctrl+L` 清屏。
- **终端浮动面板**：右下浮动替代整条占底，标题栏拖动、八向缩放、几何
  持久化；xterm 配色跟随 4 套主题（浅色 ANSI 压暗、black/white 对调），
  切换热更新不重建。
- **排队/插队**：流转中发送进队列按序排出（edit/reload 先清队列）；
  插队按钮先停当前轮再发送；`TerminalCard` 加“终端打开”（预填不执行）。
- **@-mention 文件引用**：`@` 触发工作区文件防抖搜索（网关只读端点，
  cwd 禁闭/数量字节封顶/拒二进制），选中拼 `resource` 附件进发送管线。
- **本轮改动撤销**：助手 footer“改动 N”进 TurnChanges 面板，逐文件
  Diff（复用 Git 审查）/还原（confirm + git restore）；非 git 只读。
- **发送失败自动重试**：传输类错误重发（默认 2 次 backoff），注脚成功即
  清；abort/auth/语义错误永不重试。
- Studio store 新增 `useStudioShallow` / `useStudioMessages`：选择性订阅
  视图状态，刻意排除 `messages`（流式热路径字段）。
- README 新增“桥接库三源版本对齐”小节：根 `package.json ^x.y.z` /
  `scratch` 子模组 commit pin / runner 缓存 `@latest` 三源语义与对齐策略
  （发版前 `bun update` + 锁定；实际运行版本以 `initialize` 的
  `agentInfo.version` 为准）。
- 新增 `tests/universal/presets-runner.test.ts`：断言
  `antigravity-stdio` 解析为 runner 命令（含 `@yitom/agy-acp-map@latest`、
  不含 `.exe`），codex 回归守卫同在。

### Changed
- **正式包可用 PTY**：`node-pty` 改 external（native 不可打进 cjs），
  `files` 收运行子集（去 pdb/map/单测），整包 `asarUnpack`；加载双路径
  （包内 CJS 走裸 require，Node ESM 走 createRequire）。
- **Studio 外壳重渲染修复**：`App.tsx` 原先用无选择器
  `useStudioStore()` 订阅整个 store，导致每个流式分片都重渲染整个布局。
  现改为 `useStudioShallow` 选择性订阅，`messages` 下移到真正渲染它的
  `ChatArea`（经 `useStudioMessages`）；持久化 effect 改为按需
  `getState()` 读取，不再订阅热路径。符合
  `.agents/rules/state_management.md` 的选择器订阅约定。
- **tsconfig 渐进严格化第一步**：保持 `strict:false`，新增
  `"strictNullChecks": true`（基线 `bunx tsc --noEmit` 0 错误，试开增量
  0 错误 <20 阈值）；全量 `strict:true` 暂缓（残留 4 个 TS7022
  于 `src/lib/universal-api.ts` 回放聚合），渐进路线
  （session→SSE→安装→权限/elicitation→文件终端）已写进 `tsconfig.json` 注释。
- **README 过期引用修正**：`server/acp-stdio.ts`（不存在）改为
  `server/universal/` + `server/index.ts` / `server/node.ts` 与桥自带
  `sdk-server.ts`（`bun run acp:stdio` 真入口）；`src/lib/sse-client.ts`
  改为 `src/lib/universal-api.ts`；`server/bridge/agyBridge.ts` 改为
  `server/universal/*`；核心库徽章 `v0.1.3` 改为 `v0.1.6`
  （以根 `package.json` 为准）；测试徽章改为“74 Vitest (universal)”
  并注明黑盒需本地 `bun`；目录结构小节与真实布局对齐
  （`server/universal`、`desktop`、`tests/universal`）。
- **agy 切 codex 式 runner**：`antigravity-stdio` 不再 spawn 86MB
  managed exe，改为 `bunx @yitom/agy-acp-map@latest` 直起 thin JS
  `bin.js`（与 codex 预设同构）；`registry.ts` 删除 exe override
  分支；`agent-installer.ts` 的 `MANAGED_AGENTS` 清空为通用空表，
  bridge/exe 解析（`bridgeSource` / `resolveBridgeExe` /
  dev-checkout）与 `resetHeadlessLauncherCache` 一并退役；
  `routes.ts` 删除 `/bridge-source`、`/install-state`、`/install`、
  `/install/:jobId` 端点；前端删除安装徽标/安装按钮/bridge 切换/
  自动更新开关整条线（`App`、`Sidebar`、`universal-api`）；
  `desktop/main.ts` 删除 `agy-headless.exe` 打包挂载；
  `acp:stdio` 脚本改为 `bunx @yitom/agy-acp-map@latest`；
  依赖升 `@yitom/agy-acp-map ^0.1.13`（thin npm，无大 exe）；
  `no-silent-fallbacks` 规则同步到 runner 语义（本地桥联调改走
  自定义 profile 覆盖）。
- **历史恢复丢回答修复**：`handleSend` 全程不调 `snapshotThread`，
  trailing 自动快照只在会话/线程切换后触发，流式完成后再无落盘，
  reload 回来只剩用户问。现改为每轮结束（成功/失败/abort）立即
  `snapshotThread`；`freezeMessage` 落盘只保留最终答案（+thought），
  tool 调用与结果展示层可见、永不落盘。
- **连接即 resume**：`handleConnect` 的 resume 分支之前丢弃
  `session/resume` 返回的 modes/models/config，模型选择器空到首问；
  现回应用 + `applyDefaultConfigOptions`；`handleOpenSession` 在
  load 回放成功后显式 `resume` 绑定（失败只 warn，不阻断已绑定的历史）。
  编排归 Studio，桥只负责 ACP 协议动作。
- **标题**：`index.html` 改为自有标题 `ACP Studio`。
- **桥 0.1.14（reload 对等）**：取消/失败轮也落半截文本（`partial` 标记），
  `session/load` 照常回放；子模组 pin 到桥 `9d270f4`（`v0.1.15`），CI 新增桥历史测试门禁
  （`history-partial-persist` + `session-history`）；npm 线上为 `0.1.16`
  （含本轮 MCP+partial 全部修复，已验 tarball：旧硬错无残留），
  本地基线跟进到 `^0.1.16`（`bun.lock` 同步，代码内无直接引用）。

### Fixed
- **静默错误 loud 化**（`no-silent-fallbacks` / `error_handling`）：
  `server/universal/registry.ts` 自定义 agents 文件解析/持久化失败由静默
  `return []` 改为 `console.warn` 带文件路径 + 原因（仍返回 `[]` 保活网关）；
  `server/universal/presets.ts` 的 `ACP_AGENTS_JSON` 损坏同样 `console.warn`
  保活；`src/App.tsx` 工作区默认值、配置恢复链、一次性会话清理的裸
  `.catch(()=>{})` / 空 `catch` 改为 `console.warn` / `console.debug`
  （逻辑不变）；剪贴板复制失败改 `console.debug`；
  `findRunnerBin` 逐项试探补 deterministically 无害注释。
  可预期清理失败（disconnect/close）允许忽略但均已留痕；
  本轮横切另含安全加固、agent 异步按需安装、SSE 发送互斥、前端懒加载拆分，
  细节见各专项条目（此处仅汇总，不编造版本号）。

[Unreleased]: https://github.com/yitom486/autumnflow/compare/v0.4.1...HEAD
[0.1.0]: https://github.com/yitom486/autumnflow/releases/tag/v0.1.0
[0.1.1]: https://github.com/yitom486/autumnflow/releases/tag/v0.1.1
[0.1.2]: https://github.com/yitom486/autumnflow/releases/tag/v0.1.2
[0.1.3]: https://github.com/yitom486/autumnflow/releases/tag/v0.1.3
[0.1.4]: https://github.com/yitom486/autumnflow/releases/tag/v0.1.4
[0.1.5]: https://github.com/yitom486/autumnflow/releases/tag/v0.1.5
[0.1.6]: https://github.com/yitom486/autumnflow/releases/tag/v0.1.6
[0.1.7]: https://github.com/yitom486/autumnflow/releases/tag/v0.1.7
[0.1.8]: https://github.com/yitom486/autumnflow/releases/tag/v0.1.8
[0.1.9]: https://github.com/yitom486/autumnflow/releases/tag/v0.1.9
[0.1.10]: https://github.com/yitom486/autumnflow/releases/tag/v0.1.10
[0.1.11]: https://github.com/yitom486/autumnflow/releases/tag/v0.1.11
[0.1.12]: https://github.com/yitom486/autumnflow/releases/tag/v0.1.12
[0.1.13]: https://github.com/yitom486/autumnflow/releases/tag/v0.1.13
[0.1.14]: https://github.com/yitom486/autumnflow/releases/tag/v0.1.14
[0.1.15]: https://github.com/yitom486/autumnflow/releases/tag/v0.1.15
[0.1.16]: https://github.com/yitom486/autumnflow/releases/tag/v0.1.16
[0.1.17]: https://github.com/yitom486/autumnflow/releases/tag/v0.1.17
[0.1.18]: https://github.com/yitom486/autumnflow/releases/tag/v0.1.18
[0.1.19]: https://github.com/yitom486/autumnflow/releases/tag/v0.1.19
[0.2.0]: https://github.com/yitom486/autumnflow/releases/tag/v0.2.0
[0.2.1]: https://github.com/yitom486/autumnflow/releases/tag/v0.2.1
[0.2.2]: https://github.com/yitom486/autumnflow/releases/tag/v0.2.2
[0.2.3]: https://github.com/yitom486/autumnflow/releases/tag/v0.2.3
[0.2.4]: https://github.com/yitom486/autumnflow/releases/tag/v0.2.4
[0.2.5]: https://github.com/yitom486/autumnflow/releases/tag/v0.2.5
[0.2.6]: https://github.com/yitom486/autumnflow/releases/tag/v0.2.6
[0.2.7]: https://github.com/yitom486/autumnflow/releases/tag/v0.2.7
[0.2.8]: https://github.com/yitom486/autumnflow/releases/tag/v0.2.8
[0.2.9]: https://github.com/yitom486/autumnflow/releases/tag/v0.2.9
[0.2.10]: https://github.com/yitom486/autumnflow/releases/tag/v0.2.10
[0.2.11]: https://github.com/yitom486/autumnflow/releases/tag/v0.2.11
[0.3.0]: https://github.com/yitom486/autumnflow/releases/tag/v0.3.0
[0.3.1]: https://github.com/yitom486/autumnflow/releases/tag/v0.3.1
[0.3.2]: https://github.com/yitom486/autumnflow/releases/tag/v0.3.2
[0.3.3]: https://github.com/yitom486/autumnflow/releases/tag/v0.3.3
[0.3.8]: https://github.com/yitom486/autumnflow/releases/tag/v0.3.8
[0.3.11]: https://github.com/yitom486/autumnflow/releases/tag/v0.3.11
[0.3.12]: https://github.com/yitom486/autumnflow/releases/tag/v0.3.12
[0.3.13]: https://github.com/yitom486/autumnflow/releases/tag/v0.3.13
[0.3.14]: https://github.com/yitom486/autumnflow/releases/tag/v0.3.14
[0.3.16]: https://github.com/yitom486/autumnflow/releases/tag/v0.3.16
[0.3.17]: https://github.com/yitom486/autumnflow/releases/tag/v0.3.17
[0.3.18]: https://github.com/yitom486/autumnflow/releases/tag/v0.3.18
[0.3.22]: https://github.com/yitom486/autumnflow/releases/tag/v0.3.22
[0.3.23]: https://github.com/yitom486/autumnflow/releases/tag/v0.3.23
[0.4.1]: https://github.com/yitom486/autumnflow/releases/tag/v0.4.1
