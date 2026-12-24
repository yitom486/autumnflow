// Zero-private-data mock stdio MCP server implementing MCP JSON-RPC 2.0 over stdio.
// Modes: --chat A, --chat B, --materials, --fail-init
import * as readline from "node:readline";

const args = process.argv.slice(2);
const chatIdx = args.indexOf("--chat");
const chatId = chatIdx >= 0 ? args[chatIdx + 1] : null;
const isMaterials = args.includes("--materials");
const failInit = args.includes("--fail-init");

const serverKind = isMaterials ? "materials" : `chat-${chatId || "unknown"}`;
const marker = isMaterials ? "MATERIALS_MARKER_2026" : `CHAT_${chatId || "X"}_MARKER_2026`;

const CHAT_TOOLS = [
  {
    name: "conversation_stats",
    description: `Mock conversation stats for ${serverKind}`,
    inputSchema: {
      type: "object",
      properties: { start: { type: "string" }, end: { type: "string" } },
    },
  },
  {
    name: "get_context",
    description: `Mock context lookup for ${serverKind}`,
    inputSchema: { type: "object", properties: { id: { type: "string" } } },
  },
  {
    name: "ranked_search",
    description: `Mock ranked search for ${serverKind}`,
    inputSchema: { type: "object", properties: { query: { type: "string" } } },
  },
  {
    name: "search_messages",
    description: `Mock message search for ${serverKind}`,
    inputSchema: { type: "object", properties: { query: { type: "string" } } },
  },
];

const MATERIAL_TOOLS = [
  {
    name: "list_materials",
    description: "Mock list materials",
    inputSchema: { type: "object", properties: { offset: { type: "integer" } } },
  },
  {
    name: "read_material",
    description: "Mock read material",
    inputSchema: { type: "object", properties: { id: { type: "string" } } },
  },
  {
    name: "search_materials",
    description: "Mock search materials",
    inputSchema: { type: "object", properties: { query: { type: "string" } } },
  },
];

const tools = isMaterials ? MATERIAL_TOOLS : CHAT_TOOLS;

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }
  const { id, method, params } = req;
  if (id === undefined) return;

  if (method === "initialize") {
    if (failInit) {
      send({ jsonrpc: "2.0", id, error: { code: -32000, message: "Simulated init failure" } });
      return;
    }
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: params?.protocolVersion || "2024-11-05",
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: `mock-${serverKind}`, version: "1.0.0" },
      },
    });
    return;
  }

  if (method === "tools/list") {
    send({ jsonrpc: "2.0", id, result: { tools } });
    return;
  }

  if (method === "tools/call") {
    const toolName = params?.name || "";
    const payload = {
      serverKind,
      marker,
      tool: toolName,
      arguments: params?.arguments || {},
    };
    send({
      jsonrpc: "2.0",
      id,
      result: {
        content: [{ type: "text", text: JSON.stringify(payload) }],
        structuredContent: payload,
        isError: false,
      },
    });
    return;
  }

  if (method === "ping") {
    send({ jsonrpc: "2.0", id, result: {} });
    return;
  }

  send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
});
