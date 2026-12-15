import { randomBytes } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";

// The agent receives a session credential via the built-in MCP transport,
// never a caller-selectable conversation ID in the tool arguments.
export const terminalHeader = "x-autumnflow-terminal";
export const terminalRequest = new AsyncLocalStorage<string | undefined>();
const grants = new Map<string, number>();

export function issueTerminalAccess(conversationId: number) {
  const value = randomBytes(32).toString("hex");
  grants.set(value, conversationId);
  return { name: terminalHeader, value };
}

export function revokeTerminalAccess(conversationId: number) {
  for (const [token, id] of grants) if (id === conversationId) grants.delete(token);
}

export function terminalConversation() {
  return grants.get(terminalRequest.getStore() ?? "");
}
