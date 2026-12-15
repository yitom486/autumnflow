import { randomBytes } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";

// The agent receives a session credential via the built-in MCP transport,
// never a caller-selectable conversation ID in the tool arguments.
export const terminalHeader = "x-autumnflow-terminal";
export const terminalRequest = new AsyncLocalStorage<string | undefined>();
const grants = new Map<string, number>();

export function prepareTerminalAccess() {
  const header = { name: terminalHeader, value: randomBytes(32).toString("hex") };
  return {
    header,
    // Only activate after the engine opens successfully and the conversation
    // exists. Imports don't have a durable conversation ID until that point.
    bind(conversationId: number) {
      revokeTerminalAccess(conversationId);
      grants.set(header.value, conversationId);
    },
  };
}

export function revokeTerminalAccess(conversationId: number) {
  for (const [token, id] of grants) if (id === conversationId) grants.delete(token);
}

export function terminalConversation() {
  return grants.get(terminalRequest.getStore() ?? "");
}
