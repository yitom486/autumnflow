# 状态管理规范（SQLite Durable + Chord + 瘦 zustand）

服务端会话事实源、实时状态同步与客户端本地 UI 状态严格分层，禁止在 `App.tsx` 里手写轮询、SSE reducer 或 `localStorage` 聊天缓存。

## 一、持久化事实源 → SQLite Durable Kernel（`server/durable/`）

1. 所有会话目录、元数据、轮次 transcript（`af.user` / `af.turn` / `af.compaction` / `af.rewind` / `af.notice` / `af.system`）、流式快照（`LiveTurnDoc`）、待发送队列（`InboxDoc`）、待处理审批与表单（`PendingInteractionsDoc`）、MCP 与技能开关（`CapabilitiesDoc`）、自定义 Agent 与工作区记录统一落盘在 `~/.autumnflow/autumnflow.sqlite`（WAL 模式，基于 `@earendil-works/pi-durable` + `@earendil-works/chord` `Store`）。
2. 所有写路径遵循 **commit-before-emit**：先提交 Durable 事务，再通过 `observeDoc` / `observeCommits` 推送给 Chord 订阅者；大工具输出溢写到 `~/.autumnflow/tool-output/`，数据库仅存有界预览与溢写指针。

## 二、实时状态同步 → Chord（`shared/contracts/` + `server/chord/` + `src/hooks/useChordStudio.ts`）

1. 前端经 `/api/chord` WebSocket 连接 `StudioChordHost`，使用 `useStudioCatalog`、`useConversationList`、`useConversationView(conversationId)`、`useAgentRuntime(agentId)` 订阅增量同步（`chord/delta` + `chord/react`）。
2. 所有会话操作（发送、排队、插话 steer、取消、撤回队列、Fork/检查点 Fork、Rewind、压缩上下文、模型族/思考档位切换、审批、表单回应、信任 MCP 工具）一律走 Chord typed RPC，不再维护手写 SSE 循环、重试状态机或定时轮询。
3. 视图模型（`Message[]`、`UsageState`、`SessionItem[]`、`QueuedPrompt[]`、`PendingPermission[]`、`PendingElicitation[]`）经 `src/lib/durable-view-adapter.ts` 纯函数派生，禁止在 zustand 里复制一份镜像。
4. 创建 WebSocket 连接时必须把 `new WebSocket(url)` **同步**传给 `webSocketLink(ws)`（在 `open` 之前），确保首帧 `hello` 绝不丢失。

## 三、瘦客户端 UI 状态 → zustand（`src/stores/useStudioStore.ts`）

1. zustand 仅保留纯客户端本地视图状态：`activeConversationId`、`activeAgentId`、草稿（`draft`）、待发送附件（`attachments`）、折叠/展开状态（`ui.open`）、滚动位置（`ui.scroll`）、弹窗开关与本地工作区选择。
2. 禁止把聊天记录、排队队列或审批状态持久化到 `localStorage`。
3. 组件按需用细粒度 selector 或 `useStudioShallow` 订阅；异步编排里通过 `useStudioStore.getState()` 现读最新状态。

## 四、无状态工作区工具接口 → TanStack Query / HTTP（`src/lib/acp-queries.ts` & `src/lib/universal-api.ts`）

1. 无状态本地工具端点（文件系统 `/fs/*`、Git `/git/*`、工作区搜索 `/search`、工作区校验、凭证存储、真 PTY WebSocket `/terminal/pty`）继续走 `/api/universal/*` 与 `acp-queries.ts`。
2. `universal-api.ts` 保持无状态纯工具封装，不持有会话或流式状态。
