# AutumnFlow 文档索引

> 当前版本：`0.2.x`。第一次阅读请先看 **[当前架构](06_current_architecture.md)**。
> `docs/` 下 00–05 等文档是前身 “Antigravity ACP 适配器” 时期的历史资料，
> 其中提到的 HTTP/SSE、3004 端口、PyInstaller `_MEI` 清理等内容**不再代表当前实现**。

## 当前架构与规范

| 文档 | 内容 |
| --- | --- |
| [06_current_architecture.md](06_current_architecture.md) | **当前架构总览**：Durable Kernel、Chord、StudioCore Daemon、运行时、端口、扩展落点 |
| [../README.md](../README.md) | 功能清单、安装、配置、发版 |
| [../DESIGN.md](../DESIGN.md) | UI 重设计约束、主题、动效与无障碍规范 |
| [../.agents/rules/](../.agents/rules/) | 错误处理、禁止静默降级、状态管理、UI、版本、测试约定 |
| [04_studio_skills_and_generative_ui.md](04_studio_skills_and_generative_ui.md) | Studio Skills 与生成式 UI 的 MCP 协议细节（仍适用） |
| [elicitation.md](elicitation.md) | Elicitation 表单协议与宿主实现 |
| [../CHANGELOG.md](../CHANGELOG.md) | 每个版本的行为变化与根因说明 |

## 历史资料（Antigravity 适配器时期）

以下文档保留用于追溯 2026 年之前的设计与排障记录。它们描述的是
`agy.exe` 双模适配器、HTTP/SSE、PyInstaller 临时目录等旧问题，
端口、进程模型与数据流均已过时：

- [00_master_guide_and_zed_faq.md](00_master_guide_and_zed_faq.md)
- [01_architecture_and_principles.md](01_architecture_and_principles.md)
- [02_zed_integration_guide.md](02_zed_integration_guide.md)
- [03_protocol_and_mapping_spec.md](03_protocol_and_mapping_spec.md)
- [antigravity_acp_auth_and_lifecycle.md](antigravity_acp_auth_and_lifecycle.md)
- [05_acp_native_injection_and_isolation_paradigm.md](05_acp_native_injection_and_isolation_paradigm.md)
- [message-testing.md](message-testing.md)
- [expanded_explanations/](expanded_explanations/)
- [sdk/](sdk/)

历史文档里的 `file:///d:/...` 链接是旧开发机的本地路径，无法访问；
需要查代码请直接在当前仓库搜索符号名。

## 快速开始

```bash
bun install
bun run dev            # 网关 http://127.0.0.1:25015 + 前端 http://localhost:25188
bun run dev:desktop    # Electron 桌面开发模式
bun run dev:daemon     # 开发模式 + 独立常驻 Daemon（25025）
```

生产/打包模式下网关默认 `25005`，Daemon `25006`，MCP `25920`。
端口统一由 `shared/runtime-config.ts` 解析，可用 `PORT`、`AUTUMNFLOW_DAEMON_PORT`、
`MCP_PORT` 覆盖。

浏览器模式首次打开请使用网关打印的带 `?token=` 链接；token 也可从
`~/.autumnflow/.gateway-token` 读取。所有 `/api/universal/*` 请求都需要鉴权。

## 测试与门禁

```bash
bun run typecheck          # 全仓库 strict 类型检查
bunx vitest run            # 单元/集成测试（离线，不调用真实模型）
bun run test:e2e:web       # Web 全栈 E2E（Daemon + Chord + SIGKILL 恢复）
bun run test:e2e           # Electron E2E（需要图形环境）
```

更完整的门禁说明见 [06_current_architecture.md#9-质量门禁](06_current_architecture.md#9-质量门禁)。
