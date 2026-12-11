// @vitest-environment node
/**
 * 工作区写入白名单 + 软链接防逃逸 + 终端 cwd 显式报错（Mock 黑盒全链路）：
 * 智能体经 ACP fs/write_text_file 只能写会话工作区（session cwd +
 * additionalDirectories + ACP_WORKSPACE_ROOTS）之内；根外 / 软链接逃逸一律拒绝。
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { buildApp } from "../../server/gateway";
import { startStudioCore, shutdownStudioCore } from "../../server/studio-core";
import { dangerousRootReason, isPathAllowed } from "../../server/universal/security";
import type { StudioCore } from "../../server/studio-core";
import { authedRequest } from "../helpers/gateway-auth";
import { rmTempDir } from "../helpers/tmp-cleanup";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixturePath = path.resolve(__dirname, "../fixtures/mock-acp-agent.ts");
const agentId = "mock-guard-agent";
const app = buildApp();

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "acp-guard-")));
const workspace = path.join(base, "workspace");
const extraDir = path.join(base, "extra");
const outside = path.join(base, "outside");
const dbDir = path.join(base, "db");

let core: StudioCore;

beforeAll(async () => {
  for (const d of [workspace, extraDir, outside, dbDir]) fs.mkdirSync(d, { recursive: true });
  core = await startStudioCore({
    dbPath: path.join(dbDir, "test.sqlite"),
    spoolDir: path.join(dbDir, "spool"),
  });
  await core.runtimeManager.upsertCustomAgent({
    id: agentId,
    name: "mock-guard",
    title: "Mock Guard Agent",
    description: null,
    homepage: null,
    runtimeId: null,
    command: process.platform === "win32" ? "bun.exe" : "bun",
    args: ["run", fixturePath],
    env: {},
    defaultCwd: workspace,
    authHint: null,
    installHint: null,
  });
});

afterAll(async () => {
  await shutdownStudioCore();
  rmTempDir(base);
});

async function guardTurn(conversationId: number, prompt: string): Promise<string> {
  await core.runtimeManager.sendMessage(conversationId, {
    text: prompt,
    delivery: "auto",
  });
  await core.runtimeManager.waitForTurn(conversationId);
  const win = await core.kernel.readEntriesWindow(conversationId, { limit: 20 });
  const turns = win.entries.filter((e) => e.kind === "af.turn");
  const latest = turns[turns.length - 1];
  if (!latest || latest.kind !== "af.turn") {
    throw new Error("Expected committed af.turn entry");
  }
  return latest.data.text;
}

describe("agent fs writes are confined to the session workspace (StudioHostGuard)", () => {
  it("allows writes inside session cwd and additionalDirectories", async () => {
    const conv = await core.runtimeManager.createConversation({
      agentId,
      cwd: workspace,
      additionalDirectories: [extraDir],
      openImmediately: true,
    });
    const inCwd = path.join(workspace, "sub", "a.txt");
    expect(await guardTurn(conv.conversationId, `trigger_fs_write ${inCwd}`)).toBe("GUARD:OK");
    expect(fs.readFileSync(inCwd, "utf8")).toBe("mock-write");

    const inExtra = path.join(extraDir, "b.txt");
    expect(await guardTurn(conv.conversationId, `trigger_fs_write ${inExtra}`)).toBe("GUARD:OK");
    expect(fs.existsSync(inExtra)).toBe(true);
  });

  it("rejects writes outside the allowed roots and never touches the file", async () => {
    const conv = await core.runtimeManager.createConversation({
      agentId,
      cwd: workspace,
      openImmediately: true,
    });
    const target = path.join(outside, "authorized_keys");
    const report = await guardTurn(conv.conversationId, `trigger_fs_write ${target}`);
    expect(report).toMatch(/^GUARD:ERR:/);
    expect(report).toContain("outside allowed workspace roots");
    expect(fs.existsSync(target)).toBe(false);
  });

  it("rejects `..` traversal and symlink escapes out of the workspace", async () => {
    const conv = await core.runtimeManager.createConversation({
      agentId,
      cwd: workspace,
      openImmediately: true,
    });
    const traversal = path.join(workspace, "..", "outside", "t.txt");
    expect(await guardTurn(conv.conversationId, `trigger_fs_write ${traversal}`)).toMatch(/^GUARD:ERR:/);
    expect(fs.existsSync(path.join(outside, "t.txt"))).toBe(false);

    if (process.platform !== "win32") {
      fs.symlinkSync(outside, path.join(workspace, "link-out"));
      const viaLink = path.join(workspace, "link-out", "s.txt");
      expect(await guardTurn(conv.conversationId, `trigger_fs_write ${viaLink}`)).toMatch(/^GUARD:ERR:/);
      expect(fs.existsSync(path.join(outside, "s.txt"))).toBe(false);
    }
  });

  it("refuses filesystem root / system dirs as a session workspace", async () => {
    await expect(
      core.runtimeManager.createConversation({
        agentId,
        cwd: path.parse(workspace).root,
        openImmediately: true,
      }),
    ).rejects.toThrow(/根目录|工作区|rejected|workspace|root/i);
  });
});

describe("workspace validate (adding a folder in the UI)", () => {
  async function validate(p: string) {
    const res = await app.fetch(
      authedRequest("http://127.0.0.1:3004/api/universal/workspace/validate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: p }),
      }),
    );
    return { status: res.status, body: (await res.json()) as { ok: boolean; path?: string; error?: string } };
  }

  it("still accepts a normal project folder anywhere on disk", async () => {
    const r = await validate(workspace);
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
  });

  it("rejects the filesystem root with 403", async () => {
    const r = await validate(path.parse(workspace).root);
    expect(r.status).toBe(403);
    expect(r.body.ok).toBe(false);
  });
});

describe("isPathAllowed / dangerousRootReason units", () => {
  it("treats session roots as allowed and everything else as denied", () => {
    expect(isPathAllowed(path.join(workspace, "x"), [workspace])).toBe(true);
    expect(isPathAllowed(path.join(outside, "x"), [workspace])).toBe(false);
    expect(isPathAllowed("", [workspace])).toBe(false);
    expect(
      isPathAllowed(path.join(path.parse(workspace).root, "anything"), [path.parse(workspace).root]),
    ).toBe(false);
  });

  it("flags fs root and system dirs", () => {
    expect(dangerousRootReason(path.parse(workspace).root)).toBeTruthy();
    expect(dangerousRootReason(workspace)).toBeNull();
    if (process.platform !== "win32") expect(dangerousRootReason("/etc/nginx")).toBeTruthy();
  });
});

describe("terminal cwd: explicit errors instead of silent fallback", () => {
  async function exec(body: Record<string, unknown>) {
    return app.fetch(
      authedRequest("http://127.0.0.1:3004/api/universal/terminal/exec", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  }

  it("gateway terminal/exec: missing cwd dir → 400 with the path, nothing runs", async () => {
    const ghost = path.join(base, "does-not-exist");
    const res = await exec({ cwd: ghost, command: "echo should-not-run" });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error).toContain(ghost);
  });

  it("gateway terminal/exec: cwd pointing at a file or omitted → 400", async () => {
    const file = path.join(base, "plain.txt");
    fs.writeFileSync(file, "x");
    expect((await exec({ cwd: file, command: "echo x" })).status).toBe(400);
    const omitted = await exec({ command: "echo x" });
    expect(omitted.status).toBe(400);
    expect(((await omitted.json()) as { error: string }).error).toBe("cwd is required");
  });

  it("ACP terminal/create: outside root and missing cwd are explicitly rejected back to the agent", async () => {
    const conv = await core.runtimeManager.createConversation({
      agentId,
      cwd: workspace,
      openImmediately: true,
    });
    const outsideGhost = path.join(base, "nope-dir");
    const outsideReport = await guardTurn(conv.conversationId, `trigger_terminal_create ${outsideGhost}`);
    expect(outsideReport).toMatch(/^GUARD:ERR:/);
    expect(outsideReport).toContain("outside allowed workspace roots");

    const insideGhost = path.join(workspace, "missing-subdir");
    const missingReport = await guardTurn(conv.conversationId, `trigger_terminal_create ${insideGhost}`);
    expect(missingReport).toMatch(/^GUARD:ERR:/);
    expect(missingReport).toMatch(/does not exist|not a directory/i);

    expect(await guardTurn(conv.conversationId, `trigger_terminal_create ${workspace}`)).toBe("GUARD:OK");
  });
});
