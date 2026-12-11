// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { activeWorkRouter } from "../../server/universal/http/active-work";
import { startStudioCore, shutdownStudioCore } from "../../server/studio-core";
import { rmTempDir } from "../helpers/tmp-cleanup";

let tmpDir: string | null = null;

type ActiveWorkBody = {
  ok: boolean;
  count: number;
  active: { turns: unknown[]; permissionsCount?: number };
  summary?: string;
};

afterEach(async () => {
  vi.restoreAllMocks();
  await shutdownStudioCore();
  if (tmpDir) {
    rmTempDir(tmpDir);
    tmpDir = null;
  }
});

describe("active work inspection (Durable RuntimeManager)", () => {
  it("reports nothing when idle", async () => {
    const res = await activeWorkRouter.request("http://localhost/");
    const body = (await res.json()) as ActiveWorkBody;
    expect(body.ok).toBe(true);
    expect(body.count).toBe(0);
    expect(body.active.turns).toEqual([]);
  });

  it("reports active turns and pending interactions without exposing prompt payloads", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-active-work-"));
    const core = await startStudioCore({
      dbPath: path.join(tmpDir, "test.sqlite"),
      spoolDir: path.join(tmpDir, "spool"),
    });
    vi.spyOn(core.runtimeManager, "inspectActiveWork").mockReturnValue({
      runningConversations: [42],
      activeTurns: 1,
      pendingPermissions: 1,
      pendingElicitations: 0,
      connectedAgents: ["codex"],
    });

    const res = await activeWorkRouter.request("http://localhost/");
    const body = (await res.json()) as ActiveWorkBody;
    expect(body.ok).toBe(true);
    expect(body.count).toBe(2);
    expect(body.active.turns).toEqual([{ conversationId: 42 }]);
    expect(body.active.permissionsCount).toBe(1);
    expect(body.summary).toContain("对话轮次");
    expect(body.summary).toContain("待确认权限");
  });
});
