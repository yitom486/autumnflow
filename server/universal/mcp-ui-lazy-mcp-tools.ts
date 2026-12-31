/**
 * Studio MCP meta-tools for on-demand (lazy) external MCP servers declared with
 * `"lazy": true` in `~/.autumnflow/resources/mcp.json`.
 *
 * Works seamlessly in BOTH native MCP mode and Pi Code Mode (`search_tools` +
 * `execute_code`), keeping unused stdio MCP servers at 0 processes / 0 MB RAM
 * until explicitly inspected or invoked, and auto-reclaiming idle processes.
 */
import { z } from "zod";
import { errorMessage } from "./errors";
import { getLazyMcpManager } from "./mcp-lazy-manager";
import { STUDIO_READONLY_ANNOTATIONS, type RegisterStudioToolFn } from "./mcp-ui-types";
import { getStudioToolDescriptor } from "./studio-tools";

const descFor = (name: string): string => getStudioToolDescriptor(name)!.description;

function summarizeInputKeys(schema: Record<string, unknown>): string {
  const props = schema.properties;
  if (!props || typeof props !== "object" || Array.isArray(props)) return "()";
  const required = new Set(
    Array.isArray(schema.required)
      ? schema.required.filter((item): item is string => typeof item === "string")
      : [],
  );
  const parts = Object.keys(props).map((k) => (required.has(k) ? k : `${k}?`));
  return `({ ${parts.join(", ")} })`;
}

export function registerLazyMcpTools(registerStudioTool: RegisterStudioToolFn): void {
  registerStudioTool(
    "mcp_lazy_list",
    {
      title: "列出或查看按需外部 MCP 工具",
      description: descFor("mcp_lazy_list"),
      inputSchema: {
        server: z
          .string()
          .optional()
          .describe("可选：指定按需 MCP 服务名（如 'shadcn'、'magicui'），将按需启动该服务并返回其工具列表；留空则仅列出可用服务不启动进程"),
      },
      annotations: STUDIO_READONLY_ANNOTATIONS,
    },
    async ({ server }) => {
      const manager = getLazyMcpManager();
      try {
        if (!server || !server.trim()) {
          const list = await manager.listServers();
          if (list.length === 0) {
            return {
              content: [
                {
                  type: "text",
                  text: "当前 `~/.autumnflow/resources/mcp.json` 中没有配置 `lazy: true` 的按需外部 MCP 服务。",
                },
              ],
              structuredContent: { servers: list },
            };
          }
          const lines = list.map((s) => {
            const proto = s.protocolVersion ? ` · 协议 ${s.protocolVersion}` : "";
            const state =
              s.status === "running"
                ? `运行中${s.toolCount != null ? ` (${s.toolCount} tools)` : ""}${proto}`
                : "未启动 (0 MB)";
            return `- ${s.name} (${s.transport}) · 状态: ${state}`;
          });
          return {
            content: [
              {
                type: "text",
                text: `按需外部 MCP 服务（调用 mcp_lazy_list({ server }) 查看工具，调用 mcp_lazy_call 执行，空闲 5 分钟自动回收）：\n${lines.join("\n")}`,
              },
            ],
            structuredContent: { servers: list },
          };
        }

        const inspected = await manager.inspectServer(server.trim());
        const toolLines = inspected.tools.map((t) => {
          const desc = t.description ? ` — ${t.description.slice(0, 140)}` : "";
          return `- ${t.name}${summarizeInputKeys(t.inputSchema)}${desc}`;
        });
        const protoLabel = inspected.protocolVersion ? ` · 协议 ${inspected.protocolVersion}` : "";
        return {
          content: [
            {
              type: "text",
              text: `# 按需 MCP [${inspected.server}] (${inspected.tools.length} 个工具${protoLabel})\n${toolLines.join("\n") || "(无工具)"}\n\n使用 mcp_lazy_call({ server: "${inspected.server}", tool: "<name>", arguments: { ... } }) 调用。`,
            },
          ],
          structuredContent: {
            server: inspected.server,
            transport: inspected.transport,
            protocolVersion: inspected.protocolVersion,
            protocolEra: inspected.protocolEra,
            tools: inspected.tools,
          },
        };
      } catch (err) {
        return {
          content: [{ type: "text", text: `按需 MCP 查询失败：${errorMessage(err)}` }],
          isError: true,
        };
      }
    },
  );

  registerStudioTool(
    "mcp_lazy_call",
    {
      title: "调用按需外部 MCP 工具",
      description: descFor("mcp_lazy_call"),
      inputSchema: {
        server: z.string().min(1).describe("目标按需 MCP 服务名（来自 mcp_lazy_list，如 'shadcn' / 'magicui'）"),
        tool: z.string().min(1).describe("该服务内的工具名"),
        arguments: z
          .record(z.string(), z.unknown())
          .optional()
          .describe("传递给目标工具的 JSON 参数对象"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ server, tool, arguments: toolArgs }) => {
      const manager = getLazyMcpManager();
      try {
        return await manager.callTool(server, tool, toolArgs ?? {});
      } catch (err) {
        return {
          content: [{ type: "text", text: `按需 MCP 调用失败：${errorMessage(err)}` }],
          isError: true,
        };
      }
    },
  );
}
