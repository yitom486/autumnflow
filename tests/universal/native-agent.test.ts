// @vitest-environment node
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { UniversalAgentConnection } from "../../server/universal/AgentConnection";

const fixture = fileURLToPath(new URL("../fixtures/mock-codex-app-server.mjs", import.meta.url));

it("connects directly to App Server, pages and replays threads, and routes a native approval", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "autumnflow-native-test-"));
  vi.stubEnv("AUTUMNFLOW_HOME", home);
  vi.stubEnv("AUTUMNFLOW_RESOURCES_DIR", home);
  const conn = new UniversalAgentConnection({
    id: "native-codex-test", name: "Codex", title: "Codex", runtimeId: "codex-native",
    command: process.execPath, args: [fixture], env: { CODEX_HOME: home },
  });
  try {
    await conn.connect();
    expect(conn.status()).toMatchObject({ agentInfo: { name: "codex-app-server", version: "0.170.0" } });
    expect(await conn.listSessions()).toMatchObject({ sessions: [{ sessionId: "cli-thread" }], nextCursor: "page-two" });
    expect(await conn.listSessions({ cursor: "page-two" })).toMatchObject({ sessions: [{ sessionId: "desktop-thread" }], nextCursor: null });
    expect(await conn.loadSession({ sessionId: "desktop-thread" })).toMatchObject({ replayed: [
      { sessionUpdate: "user_message_chunk", content: { text: "Previous request" } },
      { sessionUpdate: "agent_message_chunk", content: { text: "Previous answer" } },
    ] });

    const session = await conn.newSession({}) as { sessionId: string };
    const events: Array<Record<string, unknown>> = [];
    const result = await conn.prompt(session.sessionId, [{ type: "text", text: "Hello" }], (event) => {
      events.push(event);
      if (event.type === "permission_request") {
        conn.resolvePermission(String(event.permissionId), { outcome: "selected", optionId: "decline" });
      }
    });
    expect(result).toMatchObject({ stopReason: "end_turn" });
    expect(events).toContainEqual(expect.objectContaining({ type: "update", update: expect.objectContaining({
      sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Native stream" },
    }) }));
    expect(events).toContainEqual(expect.objectContaining({ type: "permission_request", sessionId: session.sessionId }));
  } finally {
    await conn.disconnect();
    vi.unstubAllEnvs();
    await fs.rm(home, { recursive: true, force: true });
  }
}, 15_000);
