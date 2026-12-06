import { createInterface } from "node:readline";

const write = (frame) => process.stdout.write(`${JSON.stringify(frame)}\n`);
const notify = (method, params) => write({ method, params });
const cwd = process.cwd();
let turnThread;

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line);
  const reply = (result) => write({ id, result });
  switch (method) {
    case "initialize": reply({ userAgent: "codex/0.170.0" }); break;
    case "initialized": break;
    case "account/read": reply({ requiresOpenaiAuth: true, account: { type: "chatgpt" } }); break;
    case "model/list": reply({ data: [] }); break;
    case "thread/list":
      if (!params.sourceKinds?.includes("appServer")) throw new Error("App Server threads were excluded");
      reply(params.cursor === "page-two" ? {
        data: [{ id: "desktop-thread", name: "Codex Desktop history", cwd }],
      } : { data: [{ id: "cli-thread", name: "Codex CLI history", cwd }], nextCursor: "page-two" });
      break;
    case "thread/start":
    case "thread/resume":
      if (params.approvalPolicy !== "on-request" || params.sandbox !== "workspace-write") throw new Error("Missing safe thread defaults");
      reply({ thread: { id: params.threadId ?? "new-thread" }, model: "test-model" });
      break;
    case "thread/items/list":
      reply({ data: [{ item: { type: "userMessage", content: [{ type: "text", text: "Previous request" }] } },
        { item: { type: "agentMessage", text: "Previous answer" } }] });
      break;
    case "turn/start":
      turnThread = params.threadId;
      reply({ turn: { id: "turn-1" } });
      notify("item/agentMessage/delta", { threadId: turnThread, delta: "Native stream" });
      write({ id: "approval-1", method: "item/commandExecution/requestApproval", params: {
        threadId: turnThread, itemId: "cmd-1", command: "fixture command", availableDecisions: ["accept", "decline"],
      } });
      break;
    case "account/rateLimits/read": reply({ rateLimits: {} }); break;
    default:
      if (id === "approval-1" && !method && result?.decision === "decline") {
        notify("turn/completed", { threadId: turnThread, turn: { id: "turn-1", status: "completed" } });
      } else if (method && id !== undefined) {
        write({ id, error: { code: -32601, message: `Unexpected method: ${method}` } });
      }
  }
}
