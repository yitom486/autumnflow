import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { handleUniversal } from "../../server/universal/routes";
import type { GitWorkspace } from "../../src/lib/universal-api";
import { parsePorcelain } from "../../server/universal/git";
import { authedRequest } from "../helpers/gateway-auth";

function req(urlPath: string): Request {
  return authedRequest(`http://localhost${urlPath}`, { method: "GET" });
}

describe("git inspection routes", () => {
  let repo = "";

  beforeEach(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), "acp-git-"));
    const run = (args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
    run(["init", "-q", "-b", "main"]);
    run(["config", "commit.gpgSign", "false"]);
    run(["config", "user.email", "t@t.t"]);
    run(["config", "user.name", "t"]);
    fs.writeFileSync(path.join(repo, "a.txt"), "one\ntwo\n");
    run(["add", "."]);
    run(["commit", "-m", "init"]);
    fs.writeFileSync(path.join(repo, "a.txt"), "one\nTWO\n");
    fs.writeFileSync(path.join(repo, "new.txt"), "hello\n");
  });

  afterEach(() => {
    if (repo) fs.rmSync(repo, { recursive: true, force: true });
  });

  it("status lists modified + untracked files with branch, and mode=tree summarizes untracked directories", async () => {
    fs.mkdirSync(path.join(repo, "untracked-dir", "nested"), { recursive: true });
    fs.writeFileSync(path.join(repo, "untracked-dir", "nested", "x.txt"), "x\n");
    fs.writeFileSync(path.join(repo, "untracked-dir", "y.txt"), "y\n");

    const res = (await handleUniversal(req(`/api/universal/git/status?cwd=${encodeURIComponent(repo)}`)))!;
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.ok).toBe(true);
    expect((data.files as Array<{ path: string }>).map((f) => f.path).sort()).toEqual([
      "a.txt",
      "new.txt",
      "untracked-dir/nested/x.txt",
      "untracked-dir/y.txt",
    ]);
    expect(data.branch).toBe("main");

    // Tree mode uses `-unormal` so untracked subdirectories collapse into a single directory entry
    const treeRes = (await handleUniversal(
      req(`/api/universal/git/status?cwd=${encodeURIComponent(repo)}&mode=tree`),
    ))!;
    expect(treeRes.status).toBe(200);
    const treeData = await treeRes.json();
    expect(treeData.ok).toBe(true);
    expect((treeData.files as Array<{ path: string }>).map((f) => f.path).sort()).toEqual([
      "a.txt",
      "new.txt",
      "untracked-dir/",
    ]);
  });

  it("file returns before/after plus unified diff", async () => {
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
    // Windows NTFS forbids `>` in filenames; test real Chinese path on disk and
    // verify literal ` -> ` parsing via parsePorcelain on all platforms.
    expect(parsePorcelain("AM 中文 -> 测试.txt\0")).toContainEqual(
      expect.objectContaining({ path: "中文 -> 测试.txt", index: "A", worktree: "M" }),
    );
    const file = process.platform === "win32" ? "中文 - 测试.txt" : "中文 -> 测试.txt";
    const target = path.join(repo, file);
    fs.writeFileSync(target, "staged");
    execFileSync("git", ["add", "--", file], { cwd: repo });
    fs.writeFileSync(target, "staged and edited");
    const data = await (await handleUniversal(
      req("/api/universal/git/status?cwd=" + encodeURIComponent(repo)),
    ))!.json();
    expect(data.files).toContainEqual(expect.objectContaining({ path: file, index: "A", worktree: "M" }));
  });

  it("restores only the reviewed working copy and keeps staged content intact", async () => {
    const file = "a.txt";
    const target = path.join(repo, file);
    const review = async () => {
      const query = new URLSearchParams({ cwd: repo, file, scope: "working" });
      const response = (await handleUniversal(req("/api/universal/git/file?" + query)))!;
      return (await response.json()).restoreSnapshot as string;
    };
    const post = async (action: "stage" | "restore", snapshot?: string, expected = 200) => {
      const request = authedRequest(`http://localhost/api/universal/git/${action}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd: repo, file, snapshot }),
      });
      const response = (await handleUniversal(request))!;
      expect(response.status, await response.text()).toBe(expected);
    };
    const original = await review();
    await post("restore", undefined, 409);
    fs.writeFileSync(target, "one\nNEW\n");
    await post("restore", original, 409);
    expect(fs.readFileSync(target, "utf8")).toBe("one\nNEW\n");
    await post("restore", await review());
    expect(fs.readFileSync(target, "utf8").replace(/\r\n/g, "\n")).toBe("one\ntwo\n");
    fs.writeFileSync(target, "later edit");
    const beforeStage = await review();
    fs.writeFileSync(target, "staged version");
    await post("stage");
    fs.writeFileSync(target, "later edit");
    await post("restore", beforeStage, 409);
    expect(fs.readFileSync(target, "utf8")).toBe("later edit");
    const beforeDelete = await review();
    fs.unlinkSync(target);
    await post("restore", beforeDelete, 409);
    expect(fs.existsSync(target)).toBe(false);
    await post("restore", await review());
    expect(fs.readFileSync(target, "utf8")).toBe("staged version");
    expect(execFileSync("git", ["show", ":a.txt"], { cwd: repo, encoding: "utf8" })).toBe("staged version");
  });

  it("rejects non-repos and path escapes", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "acp-nogit-"));
    try {
      const bad = (await handleUniversal(req(`/api/universal/git/status?cwd=${encodeURIComponent(tmp)}`)))!;
      expect(bad.status).toBe(400);
      const esc = (await handleUniversal(
        req(`/api/universal/git/file?cwd=${encodeURIComponent(repo)}&file=../../x`)
      ))!;
      expect(esc.status).toBe(400);
      expect((await esc.json()).ok).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

function createGitOpsFixture(withInitialCommit = false) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "af-git-ops-"));
  const cwd = path.join(tmp, "main");
  fs.mkdirSync(cwd);
  const file = "a.txt";
  const target = path.join(cwd, file);
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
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
  git("init", "-q", "-b", "main");
  git("config", "commit.gpgSign", "false");
  git("config", "user.name", "test");
  git("config", "user.email", "t@t.t");
  if (withInitialCommit) {
    fs.writeFileSync(target, "initial\n");
    git("add", file);
    git("commit", "-qm", "first");
  }
  return {
    tmp,
    cwd,
    file,
    target,
    git,
    call,
    cleanup: () => fs.rmSync(tmp, { recursive: true, force: true }),
  };
}

describe("git mutation, worktree, and stash routes", () => {
  it("stages individual hunks, detects stale diffs, and guards commits against branch or HEAD changes", async () => {
    const { file, target, git, call, cleanup } = createGitOpsFixture(false);
    try {
      const initial = Array.from({ length: 40 }, (_, i) => i + "\n").join("");
      fs.writeFileSync(target, initial);
      git("add", file);
      await call("action", { action: "commit", value: "first", index: (await call("workspace")).index });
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
      const review = { action: "commit", value: "second", index: (await call("workspace")).index };
      const base = git("rev-parse", "HEAD");
      git("switch", "-qc", "same-tip");
      await call("action", review, 409);
      expect(git("rev-parse", "HEAD")).toBe(base);
      git("switch", "-q", "main");
      git("commit", "--allow-empty", "--only", "-qm", "new base");
      await call("action", review, 409);
      expect(git("log", "-1", "--format=%s").trim()).toBe("new base");
      await call("action", { action: "commit", value: "second", index: (await call("workspace")).index });
    } finally {
      cleanup();
    }
  });

  it("switches branches and manages worktree creation, locking, and dirty guards", async () => {
    const { cwd, file, git, call, cleanup } = createGitOpsFixture(true);
    try {
      await call("action", { action: "branch", value: "dev" });
      await call("action", { action: "switch", value: "main" });
      await call("action", { action: "worktree", value: "feature/demo" });
      const trees = async () => ((await call("workspace")) as GitWorkspace).worktrees;
      const [main, feature] = await trees();
      expect(main).toMatchObject({ main: true, current: true, branch: "main" });
      expect(feature).toMatchObject({ main: false, current: false, branch: "feature/demo" });
      await call("worktree", { operation: "remove", snapshot: main.snapshot }, 409);
      await call("action", { action: "worktree-existing", value: "dev" });
      await call("action", { action: "worktree-existing", value: "dev" }, 409);
      const dev = async () => (await trees()).find((w) => w.branch === "dev")!;
      const linked = await dev();
      expect(execFileSync("git", ["branch", "--show-current"], { cwd: linked.dir, encoding: "utf8" }).trim()).toBe("dev");
      await call("worktree", { operation: "lock", snapshot: linked.snapshot });
      const locked = await dev();
      expect(locked.locked).toBe(true);
      await call("worktree", { operation: "remove", snapshot: linked.snapshot }, 409);
      await call("worktree", { operation: "remove", snapshot: locked.snapshot }, 409);
      await call("worktree", { operation: "unlock", snapshot: locked.snapshot });
      const remove = { operation: "remove", snapshot: (await dev()).snapshot };
      const ignored = path.join(linked.dir, "local.tmp");
      fs.appendFileSync(path.join(cwd, ".git", "info", "exclude"), "\nlocal.tmp\n");
      fs.writeFileSync(ignored, "local data");
      await call("worktree", remove, 409);
      expect(fs.readFileSync(ignored, "utf8")).toBe("local data");
      fs.unlinkSync(ignored);
      const tracked = path.join(linked.dir, file);
      fs.writeFileSync(tracked, "not committed");
      await call("worktree", remove, 409);
      expect(fs.readFileSync(tracked, "utf8")).toBe("not committed");
      execFileSync("git", ["restore", "--", file], { cwd: linked.dir });
      await call("worktree", remove);
      expect(fs.existsSync(linked.dir)).toBe(false);
      expect(git("branch", "--list", "dev")).toContain("dev");
      expect(fs.existsSync(feature.dir)).toBe(true);
    } finally {
      cleanup();
    }
  });

  it("blocks removing a worktree while a terminal command is running in it", async () => {
    const { git, call, cleanup } = createGitOpsFixture(true);
    try {
      await call("action", { action: "worktree", value: "dev" });
      const linked = ((await call("workspace")) as GitWorkspace).worktrees.find((w) => w.branch === "dev")!;
      const remove = { operation: "remove", snapshot: linked.snapshot };
      const terminal = (op: string, body: object) =>
        handleUniversal(
          authedRequest("http://localhost/api/universal/terminal/" + op, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          }),
        );
      const id = "worktree-command";
      const active = await terminal("exec", { id, cwd: linked.dir, command: 'node -e "setTimeout(() => {}, 10000)"' });
      expect(active?.status).toBe(200);
      try {
        expect((await call("worktree", remove, 409)).error).toContain("终端");
      } finally {
        await terminal("cancel", { id });
        await active?.text();
      }
      await call("worktree", remove);
      expect(fs.existsSync(linked.dir)).toBe(false);
      expect(git("branch", "--list", "dev")).toContain("dev");
    } finally {
      cleanup();
    }
  });

  it("saves and applies stashes", async () => {
    const { target, call, cleanup } = createGitOpsFixture(true);
    try {
      fs.writeFileSync(target, "temporary");
      await call("action", { action: "stash", value: "save" });
      await call("action", { action: "apply", value: (await call("workspace")).stashes[0].id });
      expect(fs.readFileSync(target, "utf8")).toBe("temporary");
    } finally {
      cleanup();
    }
  });
});
