import { createInterface } from "node:readline";

const write = (frame) => process.stdout.write(`${JSON.stringify(frame)}\n`);
const notify = (method, params) => write({ method, params });
const cwd = process.cwd();
let turnThread;
let threadSeq = 0;
const loadedThreads = new Map();

function extractMcpServers(params) {
  const raw = params?.config?.mcp_servers;
  return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
}

function buildMockMcpStatusList(servers, pollCount = 1) {
  const data = [];
  for (const [name, cfg] of Object.entries(servers)) {
    const args = Array.isArray(cfg?.args) ? cfg.args : [];
    if (args.includes("--hang-start")) {
      data.push({
        name,
        runtimeStatus: "starting",
        authStatus: "unsupported",
        tools: {},
        toolsError: null,
        resources: [],
        resourceTemplates: [],
        serverInfo: null,
      });
      continue;
    }
    if (args.includes("--delayed-register")) {
      if (pollCount <= 1) {
        continue;
      }
      if (pollCount === 2) {
        data.push({
          name,
          runtimeStatus: "starting",
          authStatus: "unsupported",
          tools: {},
          toolsError: null,
          resources: [],
          resourceTemplates: [],
          serverInfo: null,
        });
        continue;
      }
    }
    if (args.includes("--slow-start") && pollCount <= 2) {
      data.push({
        name,
        runtimeStatus: "starting",
        authStatus: "unsupported",
        tools: {},
        toolsError: null,
        resources: [],
        resourceTemplates: [],
        serverInfo: null,
      });
      continue;
    }
    if (args.includes("--fail-init")) {
      data.push({
        name,
        runtimeStatus: "failed",
        authStatus: "unsupported",
        tools: {},
        toolsError: "Simulated init failure",
        resources: [],
        resourceTemplates: [],
        serverInfo: null,
      });
      continue;
    }
    if (args.includes("--fail-tools")) {
      data.push({
        name,
        runtimeStatus: "connected",
        authStatus: "unsupported",
        tools: {},
        toolsError: "tools/list failed",
        resources: [],
        resourceTemplates: [],
        serverInfo: { name, version: "1.0.0" },
      });
      continue;
    }
    let tools = { ping: { name: "ping", inputSchema: { type: "object" } } };
    if (name === "studio-ui") {
      tools = {
        show_interactive_card: { name: "show_interactive_card", inputSchema: { type: "object" } },
        render_editorial_diagram: { name: "render_editorial_diagram", inputSchema: { type: "object" } },
      };
    } else if (args.includes("--chat")) {
      tools = {
        conversation_stats: { name: "conversation_stats", inputSchema: { type: "object" } },
        get_context: { name: "get_context", inputSchema: { type: "object" } },
        ranked_search: { name: "ranked_search", inputSchema: { type: "object" } },
        search_messages: { name: "search_messages", inputSchema: { type: "object" } },
      };
    } else if (args.includes("--materials")) {
      tools = {
        list_materials: { name: "list_materials", inputSchema: { type: "object" } },
        read_material: { name: "read_material", inputSchema: { type: "object" } },
        search_materials: { name: "search_materials", inputSchema: { type: "object" } },
      };
    }
    data.push({
      name,
      runtimeStatus: "connected",
      authStatus: "unsupported",
      tools,
      toolsError: null,
      resources: [],
      resourceTemplates: [],
      serverInfo: { name, version: "1.0.0" },
    });
  }
  return { data, nextCursor: null };
}

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line);
  const reply = (result) => write({ id, result });
  switch (method) {
    case "initialize": reply({ userAgent: "codex/0.178.0" }); break;
    case "initialized": break;
    case "account/read": reply({ requiresOpenaiAuth: true, account: { type: "chatgpt" } }); break;
    case "model/list": reply({ data: [] }); break;
    case "thread/list":
      if (!params.sourceKinds?.includes("appServer")) throw new Error("App Server threads were excluded");
      reply(params.cursor === "page-two" ? {
        data: [{ id: "desktop-thread", name: "Codex Desktop history", cwd }],
      } : { data: [{ id: "cli-thread", name: "Codex CLI history", cwd }], nextCursor: "page-two" });
      break;
    case "thread/unsubscribe":
      if (params?.threadId) loadedThreads.delete(params.threadId);
      reply({ status: "unsubscribed" });
      break;
    case "thread/start": {
      // Studio inherits the user's Codex settings when no explicit policy is sent.
      if (!process.argv.includes("--studio") || params.approvalPolicy != null || params.sandbox != null) {
        if (params.approvalPolicy !== "on-request" || params.sandbox !== "workspace-write") throw new Error("Missing safe thread defaults");
      }
      const nextId = params.threadId ?? (threadSeq === 0 ? "new-thread" : `new-thread-${threadSeq}`);
      threadSeq += 1;
      loadedThreads.set(nextId, {
        mcpServers: extractMcpServers(params),
        cwd: params.cwd ?? cwd,
        statusPolls: 0,
      });
      reply({ thread: { id: nextId }, model: "test-model" });
      break;
    }
    case "thread/resume": {
      if (!process.argv.includes("--studio") || params.approvalPolicy != null || params.sandbox != null) {
        if (params.approvalPolicy !== "on-request" || params.sandbox !== "workspace-write") throw new Error("Missing safe thread defaults");
      }
      const tid = params.threadId ?? "new-thread";
      // Mirror real Codex 0.178.0 behavior: calling thread/resume on an already-loaded
      // thread ignores updated config.mcp_servers until thread/unsubscribe is called first.
      if (!loadedThreads.has(tid)) {
        loadedThreads.set(tid, {
          mcpServers: extractMcpServers(params),
          cwd: params.cwd ?? cwd,
          statusPolls: 0,
        });
      }
      reply({ thread: { id: tid }, model: "test-model" });
      break;
    }
    case "thread/fork": {
      const forkedId = `forked-thread-${++threadSeq}`;
      // Mirror real Codex 0.178.0 behavior: bare thread/fork without config.mcp_servers gets {}.
      loadedThreads.set(forkedId, {
        mcpServers: extractMcpServers(params),
        cwd: params.cwd ?? cwd,
        statusPolls: 0,
      });
      reply({ thread: { id: forkedId }, model: "test-model" });
      break;
    }
    case "mcpServerStatus/list": {
      const state = params?.threadId ? loadedThreads.get(params.threadId) : null;
      if (state) state.statusPolls += 1;
      reply(buildMockMcpStatusList(state?.mcpServers ?? {}, state?.statusPolls ?? 1));
      break;
    }
    case "thread/items/list":
      reply({ data: [{ item: { type: "userMessage", content: [{ type: "text", text: "Previous request" }] } },
        { item: { type: "agentMessage", text: "Previous answer" } }] });
      break;
    case "turn/start":
      turnThread = params.threadId;
      reply({ turn: { id: "turn-1" } });
      if (params.input.some((block) => block.text?.includes("trigger_steer"))) {
        const wide = params.input.some((block) => block.text?.includes("trigger_steer_reflow"));
        const delta = Array.from({ length: 42 }, (_, i) =>
          `Paragraph ${i + 1}${wide ? " text that will wrap".repeat(16) : ""}\n\n`).join("");
        notify("item/agentMessage/delta", { threadId: turnThread, delta });
        break;
      }
      notify("item/agentMessage/delta", { threadId: turnThread, delta: "Native stream" });
      write({ id: "approval-1", method: "item/commandExecution/requestApproval", params: {
        threadId: turnThread, itemId: "cmd-1", command: "fixture command", availableDecisions: ["accept", "decline"],
      } });
      break;
    case "turn/steer": {
      if (params.expectedTurnId !== "turn-1") throw new Error("Unexpected turn");
      const text = params.input.find((block) => block.type === "text")?.text;
      if (text === "reject-me") {
        write({ id, error: { code: -32602, message: "Steer rejected" } });
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
      reply({ turnId: "turn-1" });
      notify("item/agentMessage/delta", { threadId: turnThread, delta: "Continuing after steer.\n\n" });
      if (text === "finish-turn") {
        notify("turn/completed", { threadId: turnThread, turn: { id: "turn-1", status: "completed" } });
      }
      break;
    }
    case "account/rateLimits/read": reply({ rateLimits: {} }); break;
    default:
      if (id === "approval-1" && !method && result?.decision === "decline") {
        notify("turn/completed", { threadId: turnThread, turn: { id: "turn-1", status: "completed" } });
      } else if (method && id !== undefined) {
        write({ id, error: { code: -32601, message: `Unexpected method: ${method}` } });
      }
  }
}
