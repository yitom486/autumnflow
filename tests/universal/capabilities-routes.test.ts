// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { capabilitiesRouter } from "../../server/universal/http/capabilities";
import { startStudioCore, shutdownStudioCore } from "../../server/studio-core";
import { rmTempDir } from "../helpers/tmp-cleanup";

let tmpDir: string;

type CapabilitiesBody = {
  ok: boolean;
  error?: string;
  mcp: {
    tools: Array<{ name: string; enabled: boolean }>;
    health?: unknown;
    agentSupports?: { http: boolean; stdio: boolean };
  };
  skills: unknown[];
};

function get(query = "") {
  return capabilitiesRouter.request(`http://localhost/${query}`);
}

function post(p: string, body: unknown) {
  return capabilitiesRouter.request(`http://localhost${p}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-caps-route-"));
  await startStudioCore({
    dbPath: path.join(tmpDir, "test.sqlite"),
    spoolDir: path.join(tmpDir, "spool"),
  });
});

afterEach(async () => {
  await shutdownStudioCore();
  rmTempDir(tmpDir);
});

describe("capabilities route (SQLite Durable CapabilitiesDoc)", () => {
  it("reports the tool catalogue, McpConnectionHealth and the skill list", async () => {
    const body = (await (await get("?agentId=codex")).json()) as CapabilitiesBody;
    expect(body.ok).toBe(true);
    expect(body.mcp.tools.map((tool: { name: string }) => tool.name)).toContain("show_interactive_card");
    expect(body.mcp.tools.every((tool: { enabled: boolean }) => tool.enabled)).toBe(true);
    expect(body.mcp.health).toBeDefined();
    expect(Array.isArray(body.skills)).toBe(true);
  });

  it("survives an unknown agent instead of failing the whole report", async () => {
    const response = await get("?agentId=ghost");
    expect(response.status).toBe(200);
    const body = (await response.json()) as CapabilitiesBody;
    expect(body.ok).toBe(true);
    expect(body.mcp.agentSupports).toEqual({ http: false, stdio: false });
  });

  it("turns a tool off and persists the new state in Durable SQLite", async () => {
    const response = await post("/tool", { name: "show_interactive_card", enabled: false });
    expect(response.status).toBe(200);
    const body = (await response.json()) as CapabilitiesBody;
    expect(body.ok).toBe(true);
    const after = (await (await get()).json()) as CapabilitiesBody;
    const tool = after.mcp.tools.find((entry: { name: string }) => entry.name === "show_interactive_card");
    expect(tool.enabled).toBe(false);
  });

  it("refuses an unknown tool or skill with 404", async () => {
    const tool = await post("/tool", { name: "not-a-tool", enabled: false });
    expect(tool.status).toBe(404);
    const skill = await post("/skill", { name: "not-a-skill", enabled: false });
    expect(skill.status).toBe(404);
  });

  it("rejects a malformed body with 400 and a reason", async () => {
    const response = await post("/tool", { enabled: false });
    expect(response.status).toBe(400);
    expect(((await response.json()) as CapabilitiesBody).error).toContain("invalid request body");
  });
});
