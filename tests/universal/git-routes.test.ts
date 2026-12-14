import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { handleUniversal } from "../../server/universal/routes";
import { parsePorcelain } from "../../server/universal/git";
import { authedRequest } from "../helpers/gateway-auth";

function req(urlPath: string): Request {
  return authedRequest(`http://localhost${urlPath}`, { method: "GET" });
}

describe("git inspection routes", () => {
  let repo = "";
  let hasGit = true;

  beforeAll(() => {
    const probe = spawnSync("git", ["--version"], { encoding: "utf8" });
    if (probe.status !== 0) {
      hasGit = false;
      return;
    }
    repo = fs.mkdtempSync(path.join(os.tmpdir(), "acp-git-"));
    const run = (args: string[]) => spawnSync("git", args, { cwd: repo, encoding: "utf8" });
    run(["init"]);
    run(["config", "user.email", "t@t.t"]);
    run(["config", "user.name", "t"]);
    fs.writeFileSync(path.join(repo, "a.txt"), "one\ntwo\n");
    run(["add", "."]);
    run(["commit", "-m", "init"]);
    fs.writeFileSync(path.join(repo, "a.txt"), "one\nTWO\n");
    fs.writeFileSync(path.join(repo, "new.txt"), "hello\n");
  });

  afterAll(() => {
    if (repo) fs.rmSync(repo, { recursive: true, force: true });
  });

  it("status lists modified + untracked files with branch", async () => {
    if (!hasGit || !repo) return;
    const res = (await handleUniversal(req(`/api/universal/git/status?cwd=${encodeURIComponent(repo)}`)))!;
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.ok).toBe(true);
    expect((data.files as Array<{ path: string }>).map((f) => f.path).sort()).toEqual(["a.txt", "new.txt"]);
    expect(typeof data.branch).toBe("string");
  });

  it("file returns before/after plus unified diff", async () => {
    if (!hasGit || !repo) return;
    const res = (await handleUniversal(req(`/api/universal/git/file?cwd=${encodeURIComponent(repo)}&file=a.txt`)))!;
    const data = await res.json();
    expect(data.ok).toBe(true);
    expect(data.binary).toBe(false);
    expect(data.before).toContain("two");
    expect(data.after).toContain("TWO");
    expect(data.unified).toContain("-two");
    expect(data.unified).toContain("+TWO");
  });

  it("never blocks the event loop while git runs", async () => {
    // spawnSync 会把整个网关堵住：文件树每次文件变动都问一次 git status，
    // 智能体提交时会连续写文件，于是回应提问、聊天流全排在后面，
    // 界面就停在"提交中…"。所以这里要求 git 路由走异步 spawn：
    // 定时器必须先于 git 响应跑出来。
    if (!hasGit || !repo) return;
    const order: string[] = [];
    const pending = handleUniversal(req(`/api/universal/git/status?cwd=${encodeURIComponent(repo)}`))
      .then(async (res) => {
        if (!res) throw new Error("expected git response");
        await res.json();
        order.push("response");
      });
    await new Promise((r) => setTimeout(r, 0));
    order.push("timer");
    await pending;
    expect(order[0]).toBe("timer");
  });

  it("keeps literal Chinese paths and both sides of mixed staged changes", async () => {
    if (!hasGit) throw new Error("git unavailable");
    // Windows NTFS forbids `>` in filenames; test real Chinese path on disk and
    // verify literal ` -> ` parsing via parsePorcelain on all platforms.
    expect(parsePorcelain("AM 中文 -> 测试.txt\0")).toContainEqual(
      expect.objectContaining({ path: "中文 -> 测试.txt", index: "A", worktree: "M" }),
    );
    const file = process.platform === "win32" ? "中文 - 测试.txt" : "中文 -> 测试.txt";
    const target = path.join(repo, file);
    fs.writeFileSync(target, "staged");
    spawnSync("git", ["add", "--", file], { cwd: repo });
    fs.writeFileSync(target, "staged and edited");
    const data = await (await handleUniversal(
      req("/api/universal/git/status?cwd=" + encodeURIComponent(repo)),
    ))!.json();
    expect(data.files).toContainEqual(expect.objectContaining({ path: file, index: "A", worktree: "M" }));
  });

  it("stages and restores a file change", async () => {
    if (!hasGit || !repo) return;
    // Stage new.txt
    const stageReq = authedRequest("http://localhost/api/universal/git/stage", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cwd: repo, file: "new.txt" }),
    });
    const stageRes = (await handleUniversal(stageReq))!;
    expect(stageRes.status).toBe(200);
    expect((await stageRes.json()).ok).toBe(true);

    // Verify a.txt restore
    const restoreReq = authedRequest("http://localhost/api/universal/git/restore", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cwd: repo, file: "a.txt" }),
    });
    const restoreRes = (await handleUniversal(restoreReq))!;
    expect(restoreRes.status).toBe(200);
    expect((await restoreRes.json()).ok).toBe(true);

    // a.txt should be reverted to original content
    expect(fs.readFileSync(path.join(repo, "a.txt"), "utf8").replace(/\r\n/g, "\n")).toBe("one\ntwo\n");
  });

  it("rejects non-repos and path escapes", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "acp-nogit-"));
    try {
      const bad = (await handleUniversal(req(`/api/universal/git/status?cwd=${encodeURIComponent(tmp)}`)))!;
      expect(bad.status).toBe(400);
      const esc = (await handleUniversal(
        req(`/api/universal/git/file?cwd=${encodeURIComponent(tmp)}&file=../../x`)
      ))!;
      expect([400, 500].includes(esc.status) || !(await esc.json()).ok).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

it("stages individual hunks, detects stale diffs, commits, switches branches and isolates worktrees", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "af-git-ops-"));
  const cwd = path.join(tmp, "main");
  fs.mkdirSync(cwd);
  const git = (...args: string[]) => {
    const result = spawnSync("git", args, { cwd, encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    return result.stdout;
  };
  const call = async (route: string, body?: object, expected = 200) => {
    const url =
      "http://localhost/api/universal/git/" +
      route +
      (route.includes("?") ? "&" : "?") +
      "cwd=" +
      encodeURIComponent(cwd);
    const res = (await handleUniversal(
      authedRequest(
        url,
        body
          ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cwd, ...body }) }
          : { method: "GET" },
      ),
    ))!;
    const data = await res.json();
    expect(res.status, JSON.stringify(data)).toEqual(expected);
    return data;
  };
  try {
    git("init", "-b", "main");
    git("config", "user.name", "test");
    git("config", "user.email", "t@t.t");
    const file = "a.txt",
      target = path.join(cwd, file);
    const initial = Array.from({ length: 40 }, (_, i) => i + "\n").join("");
    fs.writeFileSync(target, initial);
    git("add", file);
    git("commit", "-qm", "first");
    fs.writeFileSync(target, "A\n" + initial + "B\n");
    const diff = await call("file?scope=working&file=a.txt");
    expect(diff.hunks.length).toBe(2);
    const h = { action: "stage", file, id: diff.hunks[0].id };
    await call("hunk", h);
    expect(git("show", ":a.txt")).toBe("A\n" + initial);
    await call("hunk", h, 409);
    const staged = await call("file?scope=staged&file=a.txt");
    expect(staged.after).toBe("A\n" + initial);
    await call("hunk", { action: "unstage", file, id: staged.hunks[0].id });
    await call("stage", { file });
    await call("unstage", { file });
    expect(git("diff", "--cached")).toBe("");
    await call("stage", { file });
    await call("action", { action: "commit", value: "second", index: "invalid" }, 409);
    await call("action", { action: "commit", value: "second", index: (await call("workspace")).index });
    await call("action", { action: "branch", value: "dev" });
    await call("action", { action: "switch", value: "main" });
    await call("action", { action: "worktree", value: "feature/demo" });
    const ws = await call("workspace");
    expect(ws.worktrees.map((w: { branch: string }) => w.branch)).toContain("feature/demo");
    fs.writeFileSync(target, "temporary");
    await call("action", { action: "stash", value: "save" });
    await call("action", { action: "apply", value: (await call("workspace")).stashes[0].id });
    expect(fs.readFileSync(target, "utf8")).toBe("temporary");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
