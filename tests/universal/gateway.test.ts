// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { BUILTIN_AGENT_PROFILES } from "../../server/runtime/catalog";
import { AutumnFlowDurableKernel } from "../../server/durable";
import { RuntimeManager } from "../../server/runtime";
import { rmTempDir } from "../helpers/tmp-cleanup";

let tmpDir: string;
let kernel: AutumnFlowDurableKernel;
let manager: RuntimeManager;

beforeAll(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-gateway-catalog-"));
  kernel = await AutumnFlowDurableKernel.open({
    dbPath: path.join(tmpDir, "test.sqlite"),
    spoolDir: path.join(tmpDir, "spool"),
  });
  manager = new RuntimeManager(kernel);
  await manager.init();
});

afterAll(async () => {
  await manager.shutdown();
  await kernel.close();
  rmTempDir(tmpDir);
});

describe("Universal ACP Runtime Catalog & Durable Custom Agents", () => {
  it("ships 9 single-best built-in runtimes with native transports for Codex, Claude and Pi", () => {
    expect(BUILTIN_AGENT_PROFILES).toHaveLength(9);
    const byId = (id: string) => BUILTIN_AGENT_PROFILES.find((p) => p.id === id);
    expect(byId("codex")).toMatchObject({ runtimeId: "codex-native" });
    expect(byId("claude")).toMatchObject({ runtimeId: "claude-sdk" });
    expect(byId("pi")).toMatchObject({ runtimeId: "pi-native" });
    expect(byId("antigravity")).toMatchObject({ runtimeId: "antigravity-cli" });
    expect(byId("cursor")).toMatchObject({ runtimeId: "cursor-cli" });
  });

  it("ships all 9 expected built-in IDs and documents local-auth reuse", () => {
    const ids = BUILTIN_AGENT_PROFILES.map((a) => a.id);
    for (const want of [
      "codex",
      "claude",
      "antigravity",
      "opencode",
      "cursor",
      "copilot",
      "gemini",
      "deepseek",
      "pi",
    ]) {
      expect(ids).toContain(want);
    }
    for (const p of BUILTIN_AGENT_PROFILES) {
      expect(p.authHint, p.id).toBeTruthy();
    }
  });

  it("lists runtime statuses with disconnected initial state and normalized capabilities", () => {
    const statuses = manager.listRuntimes();
    expect(statuses.length).toBeGreaterThanOrEqual(9);
    const codex = statuses.find((s) => s.id === "codex")!;
    expect(codex.connected).toBe(false);
    expect(codex.authStatus).toBeNull();
    expect(codex.capabilities).toBeDefined();
    expect(codex.mcpHealth).toBeDefined();
  });

  it("rejects unknown agent ids with helpful error", () => {
    expect(() => manager.getRuntime("no-such-agent-xyz")).toThrow(/Unknown agent/);
  });

  it("persists custom agent upsert + remove in SQLite Durable CustomAgentsDoc (non-builtin only)", async () => {
    await manager.upsertCustomAgent({
      id: "test-custom",
      name: "test",
      title: "Test Custom",
      description: null,
      homepage: null,
      runtimeId: null,
      command: process.platform === "win32" ? "cmd.exe" : "echo",
      args: ["hi"],
      env: {},
      defaultCwd: null,
      authHint: "demo",
      installHint: null,
    });
    expect(manager.hasRuntime("test-custom")).toBe(true);
    const persisted = await kernel.listCustomAgents();
    expect(persisted.find((a) => a.id === "test-custom")?.authHint).toBe("demo");

    expect(await manager.removeCustomAgent("test-custom")).toBe(true);
    expect(manager.hasRuntime("test-custom")).toBe(false);
    // builtins cannot be removed (fails loud)
    await expect(manager.removeCustomAgent("codex")).rejects.toThrow(/Cannot delete built-in agent/);
  });
});
