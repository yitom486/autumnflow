# Web 与 Electron 端到端验证

测试从仓库根目录运行。两套测试都使用临时工作区、本地脚本智能体和真实应用服务，不调用云端模型。
需要 Bun、Git 和已安装的项目依赖。

## Web 工作台

先运行 `bun run build`，再运行 `bun run test:e2e:web`。Web 测试直接使用现有的 `dist/`。
首次运行若缺 Chromium，可执行 `bunx playwright install chromium`。

[web-workbench.spec.ts](web-workbench.spec.ts) 通过 Chromium、网关、Chord 守护进程和 SQLite
验证同项目会话间的终端隔离、拖动调高、分屏、浮窗、工作区切换、消息排队、审批、生成式卡片与重启恢复。通过本地模拟的 Codex App Server 验证长回复中的插话回执、原文定位、失败后的草稿恢复和从队列插话。Git 流程检查暂存、取消暂存和提交后
未暂存内容的保留，在确认期间切换分支或改写文件时检查提交与还原是否被拦截。另从已有分支创建工作树，验证终端命令和 Git 审查的目录隔离。推送目标是临时裸仓库，创建 GitHub PR 的确认框会被取消。

## Electron 桌面端

运行 `bun run test:e2e` 会先重新构建前端和 Electron，再启动隔离的桌面实例。
CI 将用例分配到四个分片，每个分片只用一个 worker，避免争用窗口和剪贴板。
可用 `bunx playwright test --list --shard=1/4 --reporter=list` 查看第一片的用例。
原生窗口可见性检查仅在带交互桌面的 Windows 本机运行。

| 测试文件 | 验证内容 |
| --- | --- |
| `mcp-graphics-reasoning-electron.spec.ts` | 原生 MCP 思维导图嵌套折叠与全屏同步、流程图汇合及循环、架构层折叠；实时推理在换行、分包 ID 变化和 230ms 间隔下保持一个思考块 |
| `acp-interactions-electron.spec.ts` | 标准 ACP 授权请求的允许一次、会话允许、拒绝及关闭；elicitation 扩展的 JSON Schema 表单填写、类型回传及跳过，验证原始反向请求恢复而非新增聊天轮次 |
| `generative-ui-electron.spec.ts` | 决策与表单回传原会话、清单、指标、React 沙箱、基本图表、流式占位及图文混排顺序 |
| `diagram-components-electron.spec.ts` | 六种原生结构化图表在明暗主题下的真实 SVG、缩放边界与重置、全屏、原生剪贴板复制、SVG 文件下载；Mermaid 流程图、时序图、状态图的流式 Markdown 渲染及预览交互、多图隔离、语法错误后的恢复 |
| `session-history-electron.spec.ts` | 应用主会话历史、外部历史导入、子会话只读查看、主会话继续输出与草稿保留 |
| `runtime-isolation-electron.spec.ts` | 开发与正式运行环境按两种顺序启动、各自连接正确网关、侧栏图标文字间距及关闭隔离 |
| `capabilities-electron.spec.ts` | 能力面板中的工具和技能列表、工具开关 |
| `chat-preview-electron.spec.ts` | 侧栏问题与回答预览的行数 |
| `interaction-panel-electron.spec.ts` | 审批弹窗、阻塞期间排队和撤回 |
| `session-isolation-electron.spec.ts` | 同会话排队和跨会话独立发送 |
| `streaming-text-electron.spec.ts` | 流式文本、滚动位置、会话切换和大段工具输出 |
| `usage-electron.spec.ts` | OpenCode 用量与上下文统计隔离 |
| `terminal-electron.spec.ts` | 验证草稿首次发送前后及切换会话时的实际 shell 目录，重载后恢复命名标签和原来的 PTY 子目录。在 Linux 上检查跨仓库切换目录、标签和 Git 审查目标 |
| `workbench-files-electron.spec.ts` | 文件树忽略规则和编辑器打开文件 |
| `dev-window-electron.spec.ts` | Windows 下 Bun / Node 网关模式均显示原生桌面窗口，不新增可见控制台，退出后释放端口并可使用原端口重启 |

图表测试通过聊天输入触发脚本智能体，结构化图表调用真实 MCP 工具并消费其返回值。
Mermaid 使用真实渲染器和浏览器指针事件，覆盖滚轮缩放、拖拽平移、键盘重置、方向键、
焦点循环与 Esc 关闭。剪贴板内容在测试后恢复；下载文件写入测试实例目录。
思维导图另覆盖明暗主题下的节点折叠、后代与连线隐藏、嵌套折叠保留、键盘操作、
全屏与卡片状态同步、缩放后继续交互及多图隔离。
测试失败保留截图与 trace；明暗主题的结构化图表截图作为附件保存。
完整报告输出到 `playwright-report/index.html`，运行 `bunx playwright show-report` 可查看。

单独运行图表矩阵：`bun run test:e2e -- e2e/diagram-components-electron.spec.ts`。
单元与集成测试运行 `bun run test`，全项目类型检查运行 `bun run typecheck`。
Windows 单元测试限制为最多 4 个 worker，避免原生子进程及 WSL 目录探测并发过高。
命令在仓库根目录运行；文件隔离测试的 `TEMP` / `TMP` 应指向仓库外目录，
以免临时路径被视为仓库工作区或 Git 子目录。
