# AutumnFlow 0.2.x 当前架构

> 适用版本：`0.2.x`（最后核对：2026-12-12）。
> 本文描述当前实际落地的 **Durable Kernel + Chord + StudioCore Daemon** 架构。
> `docs/00`–`05`、`docs/antigravity_*.md` 属于前身 Antigravity 适配器时期的历史资料，
> 不代表现在的实现；查看历史设计时请以本文和 `README.md` 为准。

## 1. 设计目标

AutumnFlow 不是“把 CLI 输出接到聊天框”的薄壳，而是一个本地优先的 agent 运行时工作台：

1. **单一事实源**：会话、轮次、排队、审批、能力开关只写 SQLite，前端不再持有第二份聊天记录。
2. **多窗口一致**：所有窗口经 Chord 订阅同一份增量状态，不靠轮询和手工重连。
3. **崩溃可恢复**：Daemon 异常退出后，重启能按 WAL 上下文续跑未完成轮次。
4. **运行时无关**：UI 只依赖 ACP 能力协商结果，不为每家 CLI 写一套聊天状态机。
5. **先提交，再广播**：任何持久化写入都先落事务，成功后才向订阅者推送。

## 2. 分层拓扑

```mermaid
flowchart TB
  subgraph Client["客户端 · Electron Renderer / Browser"]
    UI["React 19 工作台<br/>瘦 zustand + assistant-ui"]
    CC["Chord Client<br/>src/lib/chord-client.ts"]
    UAPI["无状态工具 API<br/>src/lib/universal-api.ts"]
  end

  subgraph Gateway["接入层 · Hono Gateway (25005 / dev 25015)"]
    Hono["server/gateway.ts"]
    WS["/api/chord WebSocket"]
    HTTP["/api/universal/*<br/>文件 / Git / 搜索 / PTY"]
  end

  subgraph Daemon["StudioCore Daemon (25006 / dev 25025)"]
    CH["StudioChordHost<br/>shared/contracts 四大契约"]
    RM["RuntimeManager<br/>AcpClientEngine"]
    DK["DurableKernel<br/>commit-before-emit"]
    IB["InteractionBroker<br/>审批 / 表单 / 计划"]
  end

  subgraph Storage["持久化"]
    DB[("autumnflow.sqlite<br/>WAL")]
    SPOOL["tool-output/<br/>大输出溢写"]
  end

  subgraph Agents["ACP 智能体子进程"]
    A1["Codex / Claude / Antigravity"]
    A2["OpenCode / Cursor / Copilot"]
    A3["Gemini / DeepSeek / Pi"]
  end

  UI --> CC
  CC <-->|"delta + typed RPC"| WS
  UAPI <-->|HTTP / PTY WS| HTTP
  WS --> Hono
  Hono --> CH
  CH --> RM
  CH --> DK
  RM --> IB
  RM --> DK
  DK --> DB
  DK --> SPOOL
  RM <-->|"ACP stdio (JSON-RPC)"| A1
  RM <--> A2
  RM <--> A3
```

关键点：**Chord 只承载“有状态”的会话事实，`/api/universal/*` 只承载“无状态”的本地工具。**
两者不要互相越界：文件树、Git、搜索、终端走 HTTP/PTY；会话、轮次、队列、审批走 Chord。

## 3. 进程与端口

| 运行方式 | 网关 | Daemon | MCP | Vite |
| --- | --- | --- | --- | --- |
| `bun run dev` | `25015` | `25025`（`AUTUMNFLOW_DAEMON=1` 时） | `25930` | `25188` |
| 打包版 / 生产模式 | `25005` | `25006` | `25920` | — |

- 端口来自 `shared/runtime-config.ts`，统一落在 `25000–30000`，避开 Windows 动态端口范围。
- `AUTUMNFLOW_DAEMON=1` 或 `--daemon` 启用独立常驻 Daemon；其描述文件在
  `~/.autumnflow/daemon[-dev].json`，包含 HTTP 基址、Chord WS 地址与 token。
- Electron 主进程（`desktop/main.ts` / `desktop/host.ts`）负责拉起并托管宿主进程；
  渲染进程只通过同源 HTTP/WS 访问，不直接持有内核。
- Daemon 支持 `--drain` 优雅排空：先停止接收新轮次，等待活跃轮次结算，再退出；
  `bun run daemon:restart` 默认带 `--drain`。

## 4. 数据所有权

| 数据 | 所有者 | 说明 |
| --- | --- | --- |
| 会话目录、轮次 transcript、流式快照、Inbox、审批/表单、能力开关、自定义 Agent、工作区 | SQLite Durable Kernel | 唯一事实源，见 `shared/durable-types.ts` |
| 当前会话 id、草稿、附件、折叠状态、滚动位置、弹窗开关 | zustand | 纯客户端 UI 状态，不进入 localStorage |
| 文件树、Git 状态、Provider 列表等无状态查询 | TanStack Query | 读缓存 + mutation invalidate |
| 活跃轮次、子进程句柄、PTY 会话 | RuntimeManager 内存 | 进程级状态，不持久化；轮次事实仍落 SQLite |

**禁止**：把聊天记录、排队队列、审批状态复制进 zustand 或 localStorage；
在客户端手写 SSE reducer、重连状态机或轮询。规则原文见
`.agents/rules/state_management.md`。

## 5. Durable Kernel

`server/durable/kernel.ts` 把每个聚合根建模为 Chord `Store` 文档：

- `ConversationCatalogDoc`：会话目录与排序字段。
- `ConversationMetaDoc`：单个会话的元数据、标题、模式、模型、活跃轮次指针。
- `LiveTurnDoc`：当前轮次流式快照（正文、思考、工具、用量）。
- `InboxDoc`：会话内排队提示词。
- `PendingInteractionsDoc`：待处理审批与 elicitation。
- `CapabilitiesDoc`、`WorkspacesDoc`、`CustomAgentsDoc`：全局能力/工作区/自定义运行时。

### 5.1 提交顺序

所有写路径遵循 **commit-before-emit**：

```text
业务校验 → session.commit(tx => mutate docs) → observeDoc/observeCommits 推送 → UI 更新
```

不允许先改内存再异步落盘，也不允许在事务外广播“预计会成功”的状态。

### 5.2 并发与幂等

- `admitPrompt` / `beginTurn` / `settleTurn` 在同一事务边界内串行化，避免并发发送启动两个轮次。
- 每个提示词携带 `requestId`；重放同一 `requestId` 返回原轮次，不覆盖当前轮次。
- 排队消费（`beginNextQueuedTurn`）与轮次结算共享事务，防止“结算后队列丢失”。

### 5.3 溢写与恢复

- 超过阈值的大工具输出写入 `~/.autumnflow/tool-output/`，数据库只存有界预览与指针。
- 进程异常退出后，Daemon 重启读取 WAL 中的原始目标、已完成工具、末尾输出摘要，默认自动续跑；
  连续中断达到阈值触发熔断，退回用户手动“继续执行”。

## 6. Chord 实时同步

共享契约在 `shared/contracts/index.ts`（纯 browser-safe，无 Node 依赖）：

- `StudioCatalog`：运行时目录与连接状态。
- `ConversationList`：会话列表与存活状态。
- `ConversationView`：单会话的 transcript、LiveTurn、Inbox、待处理交互。
- `AgentRuntime`：连接、会话、模式、模型、审批、表单、配额等命令面。

约束：

1. 前端在 `new WebSocket(url)` 之后**同步**调用 `webSocketLink(ws)`，再 `host.connect`；
   首帧 `hello` 不能在监听器挂载前丢失（见 `src/lib/chord-client.ts`）。
2. 断线由客户端有界指数退避重连（500ms → 5s），Chord 会自动重持 `useHold()` 引用并做 delta 追平。
3. 新增 RPC 必须同时更新 `shared/contracts` 的 schema、`server/chord/host.ts` 的 facet 和
   `src/hooks/useChordStudio.ts` 的调用侧；不允许在组件里裸发 WS 消息。
4. 多窗口不需要额外同步代码：每个窗口都是独立 Chord 客户端，服务端广播同一份提交。

### 6.1 与 Hono RPC 的关系

`/api/universal/*` 目前使用手写 `apiFetch` + 显式 TypeScript 接口，没有使用 Hono 的
`hc<typeof app>`。原因是当前路由形态不会累积 Hono 的路由 schema：

- 子路由是 `const filesRouter = new Hono(); filesRouter.get(...)` 的分离式注册，
  没有把返回值链回变量类型；
- `http/shared.ts` 的 `json()` 返回原生 `Response`，不是带状态字面量的 `c.json()`；
- `server/gateway.ts` 用 `app.all("/api/universal/*")` 把请求交给 `handleUniversal`，
  顶层 Hono 应用本身没有这些路由的声明。

因此 `hc` 无法推断路径参数、查询串和响应体。若要迁移，需要：

1. 子路由改为链式注册（或 `app.route()` 挂载带类型的子应用）；
2. 用 `c.json(data, status)` 并保留字面量状态码；
3. 从 `routes.ts` 导出 `type UniversalApi = typeof universal`，客户端用
   `hc<UniversalApi>(baseUrl, { fetch: apiFetch })`；
4. 把 PTY WebSocket、SSE/流式响应、文件下载排除在 RPC 之外。

收益是 40 余个端点的路径/参数/响应类型自动对齐；成本是客户端类型依赖服务端实现，
以及更大的类型推导开销。Chord 的会话命令不适用 Hono RPC，继续走 WebSocket 契约。

### 6.2 本地可观测性与无状态 MCP

运行时诊断采用 **本地优先** 链路，不要求部署 OTel Collector，也不会默认把遥测发往远端：

- `@earendil-works/pi-telemetry` 定义 span / metric / event 契约，
  `@earendil-works/chord/telemetry-sqlite` 负责落盘。
- 默认数据库为 `~/.autumnflow/observability.sqlite`，保留 7 天，最多排队 10,000 个 span。
  默认启用；`VITEST` 下自动关闭，`AUTUMNFLOW_TELEMETRY=0/1` 可显式覆盖。
- 每轮 `autumnflow.turn` 记录 agent、turn、conversation、模型、审批模式、耗时与终态；
  子 span 覆盖 session ensure、agent prompt、turn settle、MCP HTTP request 与重启恢复。
- 隐私边界：只记录 ID、耗时、状态、工具名称/类型和错误类型；**不记录提示词正文、
  工具输出正文、文件路径或错误 message 正文**。
- HTTP 读模型：
  - `GET /api/universal/observability/overview`
  - `GET /api/universal/observability/traces`
  - `GET /api/universal/observability/traces/:traceId`
- 前端顶栏“运维”打开 AI 原生看板，展示 KPI、成功率、P50/P95、吞吐、Agent 对比、
  最近错误、Trace 瀑布以及 Daemon / MCP / Telemetry 健康状态。“让 AI 诊断”只发送
  聚合摘要，不发送提示词或工具输出正文。
- 时间窗口统计按 SQLite cursor 分页扫描，单次总览最多 5,000 轮；超出时看板会明确标记
  `truncated`，避免把截断样本伪装成完整总量。

`studio-ui` MCP 已迁移到 MCP TypeScript SDK v2：

- 使用 `@modelcontextprotocol/server` 的 `createMcpHandler`，每个 HTTP 请求独立构造
  `McpServer`，没有 session map、连接复用、GET SSE 流或 DELETE 会话销毁。
- 现代客户端经 `server/discover` 协商到 `2026-07-28`；旧 ACP 客户端走
  `legacy: "stateless"` 兼容路径，同样不分配 `Mcp-Session-Id`。
- 不支持的 `GET /mcp` / `DELETE /mcp` 返回 `405`；工具结果统一使用
  `structuredContent`，不再维护旧 `data` 字段。
- 能力开关以 Durable `CapabilitiesDoc` 为事实源，并同步本地 override；
  下一次 `tools/list` / `tools/call` 立即反映开关，不需要重启 MCP 服务。
- `/health` 暴露首选协议、支持协议列表、`mode: "stateless"` 与实时请求数；
  `mcp-health` 分别统计发现、断连、累计请求、失败和活跃请求。

## 7. RuntimeManager 与 ACP 运行时

`server/runtime/` 统一通过 `@yitom/acp-client` 的 `AcpClientEngine` 驱动 9 个内置运行时：

`codex`、`claude`、`antigravity`、`opencode`、`cursor`、`copilot`、`gemini`、`deepseek`、`pi`。

- **能力协商**：连接后读取 ACP capabilities，决定是否显示 steer、fork、rewind、compaction、
  model variant、trusted MCP 等控件。
- **会话绑定**：会话创建后锁定运行时，不允许中途换 agent 污染上下文；换运行时必须新建会话。
- **交互代理**：`InteractionBroker` 统一处理 permission / elicitation / plan，写入 Durable 后广播。
- **轮次外事件**：turn settle 后到达的 `session/update` 不会丢弃；`RuntimeManager` 短暂缓冲后以 `userEntryId=null` 的后台 assistant turn 写入 transcript，真实新一轮开始前先冲刷缓冲，避免后台消息混入新轮次。
- **宿主守卫**：`StudioHostGuard` 把 `fs/*` 与 `terminal/*` 限制在会话 `cwd`，并做符号链接逃逸检查。
- **MCP 健康**：`McpConnectionHealth` 记录发现/断开/活跃客户端，界面只展示真实观测值。

新增运行时：在 `server/runtime/catalog.ts` 添加预设，确认 `AcpClientEngine` 的方言适配，
再补一条运行时集成测试；不要在 UI 里写 provider 分支。

## 8. 前端

- `App.tsx` 只做 Chord 驱动的装配；会话操作走 `useChordStudio` / `useStudioActions`。
- 消息视图由 `src/lib/durable-view-adapter.ts` **纯函数**投影，组件不复制状态。
- 流式渲染在 `src/components/assistant/`：Streamdown + 平滑揭示 + 思考/工具分栏；
  Markdown/XSS 边界由 `AcpMarkdown` 的组件白名单与安全 URL 检查负责。
- 生成式 UI（决策/清单/指标/表单/图表/React 沙箱）通过 `studio-ui` MCP 工具回传，
  在 `src/components/assistant/toolkit.tsx` 统一归一化参数。
- React/HTML 预览运行在 `iframe sandbox="allow-scripts"`（无 same-origin）中；
  预览代码自行引用的远程资源仍需联网。

## 9. 质量门禁

提交前与 CI 执行：

```bash
bun run typecheck          # app + server + shared + desktop
bunx vitest run            # 全量单元/集成测试
bun run audit:ui           # 语义色 token 审计
bunx vite build            # 前端构建
bun run build:electron     # Electron 主进程构建
bun run test:e2e:web       # Web 全栈 E2E（Daemon + Chord + SIGKILL 恢复）
bun run test:e2e           # Electron E2E（本地需要图形环境）
```

- `tsconfig.json` 现为 **`strict: true`**；`src/`、`server/`、`shared/`、`desktop/` 不写显式 `any`，
  外部输入先用 `unknown` + 类型守卫收窄。
- 测试环境由 `tests/setup-env.ts` 固定 token，并把 `AUTUMNFLOW_HOME` 指向临时目录，
  不读写真实用户目录。
- 新增关键路径（Durable 文档、Chord 契约、运行时命令）必须同时补单元测试；
  涉及崩溃恢复、并发轮次、审批闭环的改动补 Web E2E。

## 10. 常见改动落点

| 要改什么 | 先看哪里 |
| --- | --- |
| 新增会话字段 | `shared/durable-types.ts` → `server/durable/kernel.ts` → `durable-view-adapter.ts` |
| 新增会话命令 | `shared/contracts/index.ts` → `server/chord/host.ts` → `useChordStudio.ts` |
| 新增运行时 | `server/runtime/catalog.ts` → `agent-runtime.ts` → 运行时测试 |
| 新增生成式卡片 | `server/universal/mcp-ui-server.ts` → `toolkit.tsx` → `GenerativeCards.tsx` |
| 新增无状态工具接口 | `server/universal/http/*` → `src/lib/universal-api.ts` |
| 改主题/视觉 | `src/index.css` + `DESIGN.md` + `.agents/rules/ui_design.md` |

## 11. 相关文档

- 根目录 `README.md`：功能、安装、配置、发版。
- `.agents/rules/`：错误处理、禁止静默降级、状态管理、UI、版本、测试约定。
- `docs/03_protocol_and_mapping_spec.md` 等旧文档：历史协议资料，阅读时注意成文时间。
