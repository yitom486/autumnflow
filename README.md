# AutumnFlow（秋水）

> **English summary** — AutumnFlow (秋水) is a modern, high-precision desktop (Electron) and web workbench for coding agents powered by
> `@yitom/acp-client`, a SQLite WAL durable kernel (`@earendil-works/pi-durable` + `@earendil-works/chord`), and real-time delta-synced
> WebSocket state (`/api/chord`). It ships 9 single-best built-in runtimes (Codex, Claude Code, Antigravity, OpenCode, Cursor CLI,
> GitHub Copilot CLI, Gemini CLI, DeepSeek Harness, and Pi), reuses each CLI's own local login (no API keys stored), and supports native
> dialect capabilities (mid-turn steering, checkpoint fork, file/conversation rewind, context compaction, model family + reasoning effort
> selectors, session-trusted MCP tools, spilled large tool output viewer), integrated PTY terminal, @-file mentions, and git diff review.
> Stack: React 19 + Vite + Tailwind v4 + Base UI / beUI front end, Hono + Chord gateway (Bun or Node), SQLite durable kernel, Electron shell.

AutumnFlow（秋水）是一个**面向通用 ACP 编码智能体的全能桌面工作台**：把任何支持 ACP（Agent Client Protocol）的命令行编码智能体接进同一个高密度、高精度的现代图形界面，
在桌面端（Electron）或浏览器里与它们对话、审批操作、查看文件变更及交互式矢量图表。

---

[用户指南](./docs/user-guide/README.md) · [创建第一个会话](./docs/user-guide/start.md) · [检查一次小修改](./docs/user-guide/approvals.md)

## 功能

以下功能都已在代码中实现（括号内为主要实现位置）：

**多智能体接入（同一智能体只保留最佳运行时）**
- 内置 9 个单最佳运行时预设，全部经 `@yitom/acp-client` 的 `AcpClientEngine` 统一驱动，完整支持原生工具与方言能力（`server/runtime/catalog.ts`、`server/runtime/agent-runtime.ts`）
- 自定义智能体：界面里添加（存入 SQLite Durable `CustomAgentsDoc`），或用 `ACP_AGENTS_JSON` 环境变量注入（`src/components/universal/CustomAgentModal.tsx`）
- 连接时自动协商 `AcpClientEngine` 能力与方言（`steering`、`fork`、`rewind`、`compaction`、`modelVariantFamilies`、`trustedMcpTools`、`McpConnectionHealth`），按智能体实际能力开关界面控件

**持久化与实时同步（SQLite Durable + Chord）**
- 单一事实源：`~/.autumnflow/autumnflow.sqlite`（WAL 模式），通过 `@earendil-works/pi-durable` 与 `@earendil-works/chord` 持久化全部会话目录、每轮完整 transcript（含思考、工具调用、计划、用量、产物）、流式快照、排队收件箱（`InboxDoc`）与待处理审批/表单，多窗口与刷新零丢失（`server/durable/`）
- 实时增量同步：前后端经 `/api/chord` WebSocket 同步四大契约（`StudioCatalog`、`ConversationList`、`ConversationView`、`AgentRuntime`），彻底告别 SSE 断线重连循环与前端轮询（`shared/contracts/`、`server/chord/`、`src/hooks/useChordStudio.ts`）
- 原生会话控制：支持新建、导入外部历史、分页加载更早消息、普通/检查点 Fork、对话与文件回滚（含 Dry-Run 预演）、上下文压缩（含聚焦指令）、模型族 + 思考档位分组选择、模式与配置项切换
- 删除会话需要确认。「仅从秋水移除」保留智能体外部记录；「同时删除外部记录」仅在已连接的运行时支持时可用，外部删除未确认时保留秋水记录。

**对话与可视化**
- 流式渲染正文、思考过程（可折叠）、工具调用流、计划（plan）、会话目标（goal）、提议方案（planProposed）、slash 命令联想、结构化限额/重试/压缩/回滚记录、token 用量与缓存命中率（`src/lib/durable-view-adapter.ts`、`src/components/assistant/`）
- 超大工具输出自动溢写至 `~/.autumnflow/tool-output/` 并支持按段分页展开读取，避免大输出卡死渲染或撑爆数据库（`server/durable/output-spool.ts`、`AcpToolContents.tsx`）
- Markdown + 代码高亮（Shiki）+ Mermaid 图（按需加载）
- React/TSX 与 HTML 生成预览在隔离沙箱中运行；预览所需的 React、Babel 和 Tailwind 随应用分发，无需连接公网。预览代码自行引用的远程资源仍需联网。
- 附件：文本、图片、文件拖拽 / 粘贴；`@` 引用工作区文件（只读搜索，限定在 cwd 内）
- **消息队列**支持暂停、继续、编辑、拖动排序、置顶和撤回到草稿。置顶会等本轮结束，打断会停止本轮并优先执行指定消息。支持原生插话的运行时还可以在本轮接收补充指令。队列和暂停状态保存在 SQLite。

**审批与表单**
- 智能体请求权限（`session/request_permission`）时在输入框上方内联显示紧凑审批卡片（`InteractionPanel.tsx`），支持 Antigravity 安全警告横幅、提问型交互文案，以及 MCP 工具 **「本会话信任并批准」** 一键写入 `trustedMcpTools`
- **原生交互与富卡片的边界**：权限审批与结构化输入走 ACP 原生 `request_permission` / `elicitation`，由系统自己的交互卡片处理；`show_interactive_card` 只用于已有完整数据的方案对比、清单、指标和表单。空 options / items / metrics / fields 的 MCP 调用会直接返回工具错误，不再渲染成一张空决策卡。
- 智能体请求结构化输入（`elicitation/create`）时按 JSON Schema 渲染表单（`ElicitationCard.tsx`），待处理请求随 Durable 持久化并在多窗口同步

**代码相关**
- 宿主安全守卫（`server/runtime/host-fs.ts`）：按会话 `cwd` 隔离 `fs/read_text_file`（流式字节上限 + 防符号链接逃逸）、`fs/write_text_file`（严格限定工作区内）与 `terminal/*` 会话级终端托管
- **集成终端**默认收起，可点击会话顶部的「终端」或按 Ctrl + 反引号打开。终端停靠在当前会话下方，拖动上边缘可调高度。各会话独立保留开关、停靠或浮窗布局、标签和分屏，切换会话不会结束原有 shell。刷新后手动展开可恢复本会话的标签。支持搜索和导出。来自工具卡片的命令先进入预览，选区可加入聊天草稿。Node 网关支持真 PTY，断开后 3 分钟内可续接仍在运行的 shell，并补回断线期间最近 64 Ki 个字符的输出。Bun 网关支持可取消的单次命令。
  - 选中输出后点击「加入对话」或按 Ctrl/⌘ + Shift + Enter。输入框和聊天记录用一行显示终端名称和行数，点击可检查原文。发送时会附上所选文本、Shell 与目录，建议先检查是否包含密钥。Ctrl/⌘ + Shift + A 可全选当前终端缓冲区。
  - 点击「状态」可查看本会话每个标签页并将快照加入草稿。Linux 会区分 Shell 前台和独立前台任务，并提示系统提权限制。Shell 在前台时仍可能运行内置命令或后台任务。
  - 如需让智能体随时查询，发送首条消息后可开启「共享实时状态」。内置 `studio-ui` 的 `list_session_terminals` 只返回本会话在线 PTY 的名称、Shell、目录、前台状态、提权限制和最近执行摘要。命令行、环境变量和输出不随状态共享。共享默认关闭，收起面板或切换会话不会停止共享。可随时在面板停止，刷新页面后也会关闭。单次执行模式和无法传递会话请求头的客户端可使用快照。
  - 在新建的本机 Zsh、Bash 4.4+ 交互终端和单次执行模式中，点击工具栏的退出码可预览最近一次执行结果和耗时，选择「结果加入对话」。交互终端保留用户启动配置，临时加载命令边界钩子，不改写用户的启动文件。未加载钩子的终端仍可手动选区。
  - 结果仅在内存保留最近一次的末尾 65,536 个字符，超出会标明截断。PTY 合并标准输出和错误输出，期间的后台日志也可能一起出现。开启状态共享后，可在结果预览中选择「允许 AI 读取本次结果」。智能体可用 `read_terminal_result` 读取这一次的输出。授权在手动撤销、停止共享、下次命令完成或连接断开时失效。已发送到对话或已被读取的内容无法通过撤销收回。
- **独立工作树**在「变更 → 分支与工作树」中创建，可用新分支或未占用的本地分支。点击「打开终端」可在该工作树运行命令，点击终端分支名可审查该仓库的变更，聊天会话保持原项目。Linux 网关上的交互式终端可从 /proc 读取 shell 当前目录，执行 `cd` 后 Git 入口跟随当前标签。其他平台、单次命令及无法读取时使用标注的启动目录。锁定可防止工作树被移除。移除需确认，保留分支，工作树内有改动、未跟踪文件、忽略文件或运行中的集成终端时会拒绝操作。
- **Git 审查**分开显示暂存区和工作区，支持分块暂存、取消暂存、放弃修改、提交、分支、工作树、储藏和历史。工具记录提供可验证的文本差异时，展开本轮 Diff 后可单独撤销。先选择文件查看工作区差异，才能放弃该文件的全部未暂存修改。文件、暂存版本、分支或 HEAD 已变化时需重新审查，二进制、截断等无法完整核对的差异不支持整文件放弃。提交前也会核对分支、HEAD 和暂存内容。
- **远程与 PR** 位于「代码变更」面板。可添加 HTTPS 或 SSH 远程、抓取分支、检出、查看领先和落后数量、快进拉取及推送当前分支。拉取前请先处理工作区修改。分支分叉时会停止，推送不会强制覆盖远端。
- **GitHub PR** 支持查询当前来源分支的开放 PR，在同一 GitHub.com 仓库创建草稿或可评审 PR。先推送来源分支，再在运行网关的环境中使用 GitHub CLI 登录（`gh auth login`）。也可直接使用面板中的 GitHub 比较页链接。

**工作台**
- AI 原生运维看板：顶栏“运维”或更多菜单进入，查看本地轮次成功率、P50/P95、吞吐、Agent 对比、错误类型、Trace span 瀑布，以及 Daemon / MCP / Telemetry 健康状态；“让 AI 诊断”只使用脱敏聚合摘要（`src/components/universal/ObservabilityDashboard.tsx`、`server/observability/`）
- MCP 无状态服务：`studio-ui` 基于 MCP TypeScript SDK v2，现代客户端协商 `2026-07-28`，旧客户端走无状态兼容路径；每个请求独立构造 server，不分配会话 ID，能力开关在下一次请求立即生效（`server/universal/mcp-ui-server.ts`）
- 文件树（react-arborist）：懒加载、虚拟滚动、键盘导航、拖拽移动、重命名、新建、删除进回收站、git 状态徽标，磁盘变化自动刷新（`src/components/workbench/FileTreePanel.tsx`）
- 代码编辑器（CodeMirror 6）：预览 / 固定标签、未保存圆点、Ctrl/⌘+S 保存、冲突检测；`@codemirror/merge` 并排 / 统一对比；智能体改了已打开的文件会自动重载并高亮改动行（`src/components/workbench/EditorPane.tsx`）
- 文件接口 `/api/universal/fs/*`（list / read / write / create / rename / delete / watch），全部限定在工作区内（`server/universal/http/files.ts`）
- 原生菜单 + 标题栏菜单 + 命令面板（Ctrl/⌘+Shift+P）共用命令注册表（`desktop/menu.ts`、`src/lib/commands.ts`、`src/hooks/useWorkbenchCommands.ts`）；多窗口，每个窗口各自的工作区
- 设置 → 关于与更新：版本、更新状态 / 进度、自动检查开关（`src/components/workbench/SettingsModal.tsx`）

| 快捷键（mac 上 Ctrl = ⌘） | 作用 |
| --- | --- |
| Ctrl+Shift+P | 命令面板 |
| Ctrl+O / Ctrl+Shift+N | 打开文件夹 / 新建窗口 |
| Ctrl+B / Ctrl+Shift+E / Ctrl+` | 切换侧栏 / 文件树 / 终端 |
| Ctrl+S / Ctrl+W | 保存 / 关闭标签页 |
| Ctrl+, | 设置 |

**外观**
- 4 套主题：dark / oled / dim / light，终端配色跟随主题（`src/stores/useThemeStore.ts`）

### 工作台增强

- **可调分栏**：侧栏、文件树、编辑器、聊天均可拖拽调整宽度，布局自动保存
- **拖拽引用**：从文件树或系统（桌面版）拖文件/文件夹到输入框，工作区内路径变成 @ 引用标签
- **Notebook 查看器**：只读预览 `.ipynb`（不运行内核），HTML 输出沙箱隔离
- **Markdown 可视化编辑**：`.md` 可在阅读 / 编辑 / 源码三种视图间切换，避免仅格式变化的 diff
- **数学公式**：聊天消息支持 `$...$` / `$$...$$` KaTeX 渲染

## 支持的智能体

| 预设 ID | 名称 | 运行时 / 启动方式 | 登录方式 |
| --- | --- | --- | --- |
| `codex` | Codex | `codex-native`（`codex app-server --listen stdio://`） | 通过 `codex login` 登录，复用本机 Codex 账户与会话目录 |
| `claude` | Claude Code | `claude-sdk`（Anthropic Claude Agent SDK + 本机 `claude`） | `ANTHROPIC_API_KEY` 或官方支持的云提供商 |
| `antigravity` | Antigravity | `antigravity-cli`（`bunx @yitom/agy-acp-map@latest`） | 需先安装并登录 Google Antigravity CLI（`agy`） |
| `opencode` | OpenCode | `opencode`（`opencode acp`） | 复用 OpenCode 配置 |
| `cursor` | Cursor CLI | `cursor-cli`（`agent acp`） | 复用 Cursor CLI 登录 |
| `copilot` | Copilot CLI | `copilot`（`copilot --acp --stdio`） | 复用 Copilot CLI 登录 |
| `gemini` | Gemini CLI | `gemini`（`gemini --acp`） | 复用 Gemini CLI 登录 |
| `deepseek` | DeepSeek Harness | `deepseek`（`bunx @deepseek-ai/dsh@latest --profile acp`） | 见 dsh 文档 |
| `pi` | Pi Coding Agent | `pi-native`（`pi --mode rpc`） | 复用本机 Pi 配置与登录态 |

需要先自行安装对应的官方 CLI 并完成登录；未安装时连接会直接报错并给出安装提示。

在 Codex 的「导入外部历史」中可以分页浏览本机 Codex 会话，包括 CLI 和 App Server 写入的记录。ChatGPT 网页上的普通对话属于另一个产品历史。之前通过 ACP 桥写入 AutumnFlow 专用 `codex-home` 的会话仍保存在原处，如需打开这些会话，可将自定义 Codex 配置的 `CODEX_HOME` 指向该目录。

## 架构

完整的分层、进程模型、数据所有权与扩展落点见 [`docs/06_current_architecture.md`](./docs/06_current_architecture.md)。


```mermaid
flowchart LR
  UI["前端 React 19 + Vite<br/>src/ (Chord Client + 瘦 zustand)"] -- "Chord WebSocket<br/>/api/chord (Delta Sync + RPC)" --> CH["StudioChordHost<br/>server/chord/"]
  UI -- "HTTP / PTY WS<br/>/api/universal/*" --> GW["网关 Hono<br/>server/gateway.ts"]
  CH --> DK["SQLite Durable Kernel<br/>server/durable/ (WAL)"]
  CH --> RM["RuntimeManager<br/>server/runtime/"]
  RM --> DK
  RM --> SDK["@yitom/acp-client<br/>AcpClientEngine (原生工具 & 方言)"]
  SDK -- "原生协议 / ACP stdio" --> A["Codex / Claude / Antigravity / Pi / OpenCode / Cursor / Copilot / Gemini / DeepSeek"]
  SDK -- "宿主守卫回调" --> FS["StudioHostGuard<br/>工作区边界 · 终端托管"]
  E["Electron 主进程<br/>desktop/main.ts + host.ts"] -. "托管网关、Chord 与 Durable 内核" .-> GW
```

- **前端**（`src/`）：React 19、assistant-ui、`@earendil-works/chord/react` 实时增量订阅、瘦 zustand（仅管本地 UI/草稿/弹窗）、Tailwind CSS v4、Base UI / beUI、xterm.js。
- **网关与 Chord 宿主**（`server/`）：Hono 应用提供 `/api/chord` WebSocket 实时契约同步与无状态 `/api/universal/*` 工作区/Git/PTY 接口；支持 Bun（`server/index.ts`）、Node（`server/node.ts`）与 Electron（`desktop/host.ts`）。
- **持久化内核**（`server/durable/`）：基于 `@earendil-works/chord` `Store` 与 `@earendil-works/pi-durable` `Session`，单一 `~/.autumnflow/autumnflow.sqlite` WAL 数据库统一托管会话、轮次、排队队列、审批与大输出溢写。
- **Agent 运行时层**（`server/runtime/`）：统一经 `@yitom/acp-client` `AcpClientEngine` 驱动 9 大最佳内置运行时与自定义智能体，完整接入方言能力、会话级文件系统守卫与 `McpConnectionHealth`。
- **桌面端**（`desktop/`）：Electron 主进程内启动宿主服务，同源加载打包好的前端。

## 快速开始

### 环境要求
- [Bun](https://bun.sh) 1.2+（构建、开发脚本都用 bun）
- 至少一个已安装并登录的 ACP 智能体 CLI（见上表）
- Linux 上首次安装需要 C/C++ 编译工具（`build-essential`），因为 `node-pty` 没有 Linux 预编译包

### 开发

```bash
git clone --recurse-submodules https://github.com/yitom486/autumnflow.git
cd autumnflow
bun install

bun run dev            # 网关 http://127.0.0.1:25015 + 前端 http://localhost:25188
bun run dev:desktop    # Electron 桌面开发模式（默认 Bun 网关，终端为单次执行）
ACP_GATEWAY=node bun run dev:desktop   # 改用 Node 网关，启用真 PTY 终端
```

网关启动时会在终端打印一条 `open the UI with: http://localhost:25188/?token=...` 链接，用它打开 → 选择智能体 → 连接 → 新建会话 → 发送。

网关的所有 `/api/universal/*` 接口（包括终端执行）都要求访问令牌：Electron 桌面版自动带上；浏览器模式第一次用上面的链接打开，前端会记住令牌并从地址栏抹掉，也可以在令牌页粘贴 `~/.autumnflow/.gateway-token` 的内容。

### 检查与构建

```bash
bunx tsc --noEmit               # 类型检查
bunx vitest run                 # 全量单元/集成测试（CI 同款，离线，不调用任何真实模型）
bun run build                   # 前端构建到 dist/
bun run build:electron          # 打包 Electron 主进程到 electron-dist/
bun run package:win             # 或 package:mac / package:linux，产物在 release/
```

### 安装包

到 [Releases](https://github.com/yitom486/autumnflow/releases) 下载：Windows（NSIS `.exe`）、macOS（Apple Silicon `.dmg` / `.zip`）、Linux（`.AppImage` / `.deb`）。安装包目前未签名，Windows 可能出现 SmartScreen 提示，macOS 需要在“隐私与安全性”里允许打开。

## 配置

| 变量 / 文件 | 作用 | 默认值 |
| --- | --- | --- |
| `PORT` | 网关端口 | 生产 `25005` / 开发 `25015` |
| `ACP_AGENTS_JSON` | 追加 / 覆盖智能体定义（JSON 数组） | 空 |
| `ACP_AGENTS_FILE` | 自定义智能体持久化文件 | `~/.autumnflow/agents.json` |
| `ACP_WORKSPACE_ROOTS` | 额外允许智能体写入的目录（`;` 或 `:` 分隔）；会话工作区本身始终允许 | 网关当前目录 |
| `ACP_GATEWAY_TOKEN` | 网关访问令牌 | 自动生成，存于 `~/.autumnflow/.gateway-token` |
| `ACP_PUBLIC_DIR` | 网关托管的前端目录 | `./dist` |
| `ACP_GATEWAY` | `dev:desktop` 使用的网关（`bun` / `node`） | `bun` |
| `AUTUMNFLOW_TELEMETRY` | 本地可观测性开关（`1` 开 / `0` 关） | 开启；测试环境关闭 |

本地可观测性数据写入 `~/.autumnflow/observability.sqlite`，默认保留 7 天。只记录轮次、
agent、耗时、状态、工具名称/类型与错误类型，不记录提示词正文、工具输出正文、文件路径或
错误 message 正文。原始 trace 也可通过 `/api/universal/observability/overview`、
`/traces`、`/traces/:traceId` 读取。

## 在 Zed 等编辑器中使用 Antigravity

Antigravity 桥接（`@yitom/agy-acp-map`）本身就是标准 ACP stdio 服务，可以直接配置进 Zed：

```json
{
  "agent_servers": {
    "antigravity": { "command": "bunx", "args": ["@yitom/agy-acp-map@latest"] }
  }
}
```

没装 bun 时把 `command` 换成 `npx`，`args` 换成 `["-y", "@yitom/agy-acp-map@latest"]`。更多细节见 [`docs/02_zed_integration_guide.md`](./docs/02_zed_integration_guide.md)。

## 项目结构

```text
autumnflow/
├── shared/
│   ├── durable-types.ts         # SQLite Durable 条目与文档强类型契约
│   └── contracts/index.ts       # Chord 远程契约（StudioCatalog / ConversationList / ConversationView / AgentRuntime）
├── server/
│   ├── index.ts / node.ts       # Bun / Node 网关入口
│   ├── studio-core.ts           # 统一装配 DurableKernel + RuntimeManager + StudioChordHost
│   ├── gateway.ts               # Hono 应用：鉴权、/api/universal/*、静态文件
│   ├── durable/                 # SQLite WAL 持久化内核、文档、溢写与流式投影器
│   ├── runtime/                 # 9 大单最佳运行时目录、AcpClientEngine 封装、StudioHostGuard、RuntimeManager、McpConnectionHealth
│   ├── chord/                   # StudioChordHost、Bun/Node WebSocket 桥接
│   └── universal/               # 无状态工作区 / 文件 / Git / 搜索 / PTY / studio-ui MCP 服务
├── src/
│   ├── App.tsx                  # 主界面（纯 Chord 驱动）
│   ├── lib/chord-client.ts      # 浏览器 Chord 客户端与自动重连 WS
│   ├── lib/durable-view-adapter.ts # Durable/Chord 快照到前端视图模型的纯投影
│   ├── hooks/useChordStudio.ts  # Chord 实时订阅与 RPC Hooks
│   ├── stores/                  # 瘦 zustand UI 状态
│   └── components/              # 聊天、侧边栏、终端、git、审批、原生方言控件等组件
├── desktop/                     # Electron 主进程、preload、host、构建脚本
├── tests/                       # Vitest 测试（durable / runtime / chord / universal / desktop）
└── docs/                        # 当前架构、协议、Zed 集成、历史资料
```

## 路线图

- [x] 网关令牌真正生效：前端和非浏览器调用都必须带令牌
- [x] 智能体读写文件与终端限制在会话工作区内
- [x] 会话历史、工具调用、排队队列与审批持久化到本地 SQLite WAL 数据库（Durable Kernel）
- [x] 前后端实时增量同步（Chord WebSocket，多窗口实时一致）
- [x] 文件树与代码查看 / 编辑器
- [x] 基于检查点的 Fork 与回滚（支持方言的运行时，含 Dry-Run 预演）
- [x] 本地提交、分支、工作树、远程同步和创建 GitHub PR
- [x] 多个会话并行运行与跨会话状态隔离
- [ ] 跨会话的用量与费用统计

## 应用配置目录、长期指令与 Skills

通过 Studio 启动的 agent 默认读取应用自有的 `~/.autumnflow/resources/`（首次启动会从旧 `~/.acp-client/` 复制一次）。可用绝对路径环境变量 `AUTUMNFLOW_RESOURCES_DIR` 指向另一套配置；此入口不修改 agent 的全局配置、认证 HOME 或项目工作目录。

```text
~/.autumnflow/resources/
  AGENTS.md                 通用长期规则；首次生成后保留你的编辑
  SYSTEM.md                 附加指令，与 AGENTS.md 合并交付
  skills/<name>/SKILL.md     技能，可通过 studio-ui 按需读取
  mcp.json                  应用级 MCP 描述符：{"mcpServers":[]}
  sessions/studio-*/        每个连接独占的生成快照，正常断开后清理
```

`SYSTEM.md` 是应用约定的文件名，不代表所有 CLI 都有通用的 system-prompt 参数，也不会替换供应商内置提示词。Studio 复用 `@yitom/acp-client` 的运行时适配器：已验证的桥优先走原生配置入口；未知版本保留明确标记的首轮用户上下文兼容模式。agy 0.1.24 bridge 通过 `_meta.appResources.directory` 生成会话私有附加目录，确认后不再将规则粘贴到用户消息。agent 的上下文压缩、管理员策略及模型遵从仍由运行时控制，不能承诺永不遗忘。

修改规则后重新连接 agent，使新连接生成新快照；恢复、加载和派生会话同样传递当前连接的资源绑定。技能工具读取源目录中的文档，原生技能使用连接快照。默认内置技能只补充缺失文件，不覆盖已有正文。技能目录与文件不接受符号链接，只复制 Markdown 文档，不复制凭据或可执行脚本。独立连接互不删除对方的快照；强制结束应用可能留下快照目录。

`mcp.json` 使用 ACP 描述符数组，例如 HTTP 服务 `{ "type":"http", "name":"my-tool", "url":"http://127.0.0.1:12345/mcp", "headers":[] }`，stdio 服务 `{ "name":"my-tool", "command":"node", "args":["/absolute/server.cjs"], "env":[] }`。调用方同名配置优先；Studio 自带的 MCP 地址仍按实际监听端口注入，不固化到磁盘。agy 全局 MCP 注册模式会被拒绝。应用配置目录不会加入项目可写根。

连接状态的 `resources` 字段提供源目录、快照目录、配置摘要、桥版本、技能目录和各会话的交付方式。它反映配置交付事实；实际模型读取需另行验证。新增测试覆盖源文件保留、快照隔离、版本门、兼容引导、局部 MCP 与清理；本机真实 agy 已用仅存在于规则/技能文档中的随机标记验证读取。

## 参与贡献

真实 Electron 端到端测试：运行 `bun run test:e2e`。测试会先完成前端类型检查、构建与 Electron 主进程构建，再启动独立应用实例；需要本机已安装 Bun 和项目依赖。

测试仅脚本化模型输出，真实执行 ACP 通信、studio-ui MCP 工具、聊天渲染和卡片操作回传，验证决策与表单在原会话中继续回答。每例使用临时工作区、独立用户数据和动态网关端口。失败截图与 trace 保存在 `test-results/`，可用 `bunx playwright show-trace <trace.zip路径>` 查看。

1. Fork 并新建分支
2. 提交前运行 `bun run typecheck` 和 `bunx vitest run`
3. 在 `CHANGELOG.md` 的 `Unreleased` 小节添加条目
4. 提交 PR

项目约定见 `.agents/rules/`（错误处理、禁止静默降级、状态管理、UI 设计、版本管理）。

## 自动更新与发版

- 打包版启动后自动检查 [GitHub Releases](https://github.com/yitom486/autumnflow/releases)（启动 10 秒后一次，之后每 4 小时）。在支持原地更新的平台上，发现新版后**默认后台自动下载**，下载完成弹出 **重启并更新**（窗口在后台则发系统通知）；Windows NSIS / Linux AppImage 不点也会在退出应用时静默安装，不走安装向导。
- Windows：首次安装走向导，可选择安装目录；之后的更新在后台静默安装到同一目录（安装器从注册表 `InstallLocation` 读回原目录）。若把它装到需要管理员权限的目录（如 `C:\Program Files`），更新时会弹一次 UAC 确认。
- 平台支持：Windows ✅（静默原地更新）；Linux AppImage ✅（静默原地更新）；Linux `.deb` ✅（后台自动下载，点击“重启并更新”经 `pkexec` 系统授权原地覆盖并重启）；macOS（暂未签名）只提示新版并打开下载页。设置 `ACP_DISABLE_UPDATES=1` 可关闭检查，或在“设置 → 关于与更新”关掉自动检查与下载；菜单“检查更新…”随时手动检查。
- 发版：先在 `CHANGELOG.md` 的 `[Unreleased]` 写条目，然后 `bun run release:patch`（默认只升 patch，minor/major 需显式放行）→ 提交 → `git tag vX.Y.Z && git push --tags`。Release 工作流打包三平台，并用 `bun run release:notes X.Y.Z` 截取的 CHANGELOG 小节作为 Release 说明。

## 许可证

本项目基于 [MIT 许可证](LICENSE) 开源。
