import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseNumstatZ } from "../../server/universal/git";
import { gitRouter } from "../../server/universal/http/git";
import { WorkspaceChangesDock } from "../../src/components/universal/WorkspaceChangesDock";
import { rmTempDir } from "../helpers/tmp-cleanup";

const { gitNumstatMock } = vi.hoisted(() => ({
  gitNumstatMock: vi.fn(),
}));

vi.mock("../../src/lib/universal-api", async (original) => ({
  ...(await original<typeof import("../../src/lib/universal-api")>()),
  gitNumstat: gitNumstatMock,
}));

describe("git/numstat backend and WorkspaceChangesDock UI", () => {
  let tmpRepo = "";

  beforeEach(() => {
    tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "af-numstat-"));
  });

  afterEach(() => {
    document.body.innerHTML = "";
    vi.restoreAllMocks();
    rmTempDir(tmpRepo);
  });

  it("parses NUL-delimited git numstat entries including spaces, renames, and binaries", () => {
    const raw = [
      "12\t3\tsrc/my file.ts",
      "5\t1\t",
      "src/old.ts",
      "src/new.ts",
      "-\t-\tassets/logo.png",
      "",
    ].join("\0");
    const parsed = parseNumstatZ(raw);
    expect(parsed.get("src/my file.ts")).toEqual({
      path: "src/my file.ts",
      additions: 12,
      deletions: 3,
      binary: false,
    });
    expect(parsed.get("src/new.ts")).toEqual({
      path: "src/new.ts",
      additions: 5,
      deletions: 1,
      binary: false,
    });
    expect(parsed.get("assets/logo.png")).toEqual({
      path: "assets/logo.png",
      additions: 0,
      deletions: 0,
      binary: true,
    });
  });

  it("serves accurate tracked + untracked line counts from GET /numstat", async () => {
    const git = (...args: string[]) =>
      execFileSync("git", args, {
        cwd: tmpRepo,
        stdio: "pipe",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
      });
    git("init");
    fs.mkdirSync(path.join(tmpRepo, "src"), { recursive: true });
    fs.writeFileSync(path.join(tmpRepo, "src", "app.ts"), "line1\nline2\nline3\n", "utf8");
    git("add", ".");
    git("commit", "-m", "initial");

    // Modify tracked file (+2, -1) and add untracked file (+3)
    fs.writeFileSync(path.join(tmpRepo, "src", "app.ts"), "line1\nchanged\nextra\nline3\n", "utf8");
    fs.writeFileSync(path.join(tmpRepo, "src", "new.ts"), "a\nb\nc\n", "utf8");

    const res = await gitRouter.request(
      `/numstat?cwd=${encodeURIComponent(tmpRepo)}`,
      { method: "GET" },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      totalFiles: number;
      totalAdditions: number;
      totalDeletions: number;
      files: Array<{ path: string; additions: number; deletions: number }>;
    };
    expect(body.ok).toBe(true);
    expect(body.totalFiles).toBe(2);
    expect(body.totalAdditions).toBe(5);
    expect(body.totalDeletions).toBe(1);
    expect(body.files.find((f) => f.path === "src/app.ts")).toMatchObject({
      additions: 2,
      deletions: 1,
    });
    expect(body.files.find((f) => f.path === "src/new.ts")).toMatchObject({
      additions: 3,
      deletions: 0,
    });
  });

  it("renders collapsed by default, expands changed files on click, and opens review", async () => {
    gitNumstatMock.mockResolvedValue({
      ok: true,
      repo: "/repo",
      branch: "master",
      totalFiles: 2,
      totalAdditions: 97,
      totalDeletions: 12,
      truncated: false,
      files: [
        { path: "server/durable/projector.ts", status: "M", additions: 95, deletions: 11, binary: false },
        { path: "scripts/audit-ui.ts", status: "M", additions: 2, deletions: 1, binary: false },
      ],
    });

    const onOpenReview = vi.fn();
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    await act(async () => {
      root.render(
        <QueryClientProvider client={qc}>
          <WorkspaceChangesDock cwd="/repo" isStreaming={false} onOpenReview={onOpenReview} />
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(host.textContent).toContain("2 个文件已修改");
    });
    expect(host.textContent).toContain("+97");
    expect(host.textContent).toContain("−12");
    expect(host.textContent).not.toContain("projector.ts");

    // Review button opens overall review
    const reviewBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("审查"),
    )!;
    await act(async () => reviewBtn.click());
    expect(onOpenReview).toHaveBeenCalledWith();

    // Clicking trigger expands list, clicking file opens file-scoped review
    const trigger = host.querySelector('[data-slot="workspace-changes-trigger"]') as HTMLButtonElement;
    await act(async () => trigger.click());
    expect(host.textContent).toContain("projector.ts");
    expect(host.textContent).toContain("server/durable");
    expect(host.textContent).toContain("+95");

    const fileBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("projector.ts"),
    )!;
    await act(async () => fileBtn.click());
    expect(onOpenReview).toHaveBeenCalledWith("server/durable/projector.ts");

    await act(async () => root.unmount());
    host.remove();
  });
});
