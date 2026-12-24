// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { handleUniversal } from "../../server/universal/routes";
import { authedRequest } from "../helpers/gateway-auth";
import * as runner from "../../server/universal/git";

let root: string, cwd: string, origin: string;
function git(dir: string, ...args: string[]) {
  return execFileSync(
    "git",
    ["-c", "user.name=Tester", "-c", "user.email=t@example.com", "-c", "commit.gpgSign=false", ...args],
    { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  ).trim();
}
function commit(dir: string, value: string) {
  writeFileSync(join(dir, "file.txt"), value);
  git(dir, "add", "file.txt");
  git(dir, "commit", "-qm", value);
  return git(dir, "rev-parse", "HEAD");
}
async function call(body?: object, status = 200, remote = "origin") {
  const url = "http://localhost/api/universal/git/remote?" + new URLSearchParams({ cwd, remote });
  const res = (await handleUniversal(
    authedRequest(
      url,
      body
        ? {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ cwd, remote, ...body }),
          }
        : {},
    ),
  ))!;
  const data = await res.json().catch(() => null);
  expect(res.status, JSON.stringify(data)).toBe(status);
  return data;
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "af-remote-"));
  cwd = join(root, "work");
  origin = join(root, "local remote.git");
  mkdirSync(cwd);
  git(root, "init", "-b", "main", "--bare", origin);
  git(cwd, "init", "-b", "main");
  git(cwd, "remote", "add", "origin", origin);
  commit(cwd, "one");
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

it("publishes the reviewed commit, tracks it, fetches without merging and only pulls clean fast-forwards", async () => {
  const initial = await call();
  expect(initial).toMatchObject({ branch: "main", remote: "origin", target: "main", ahead: null });
  await call({ action: "push", version: initial.version });
  expect(git(cwd, "rev-parse", "--abbrev-ref", "@{u}")).toBe("origin/main");
  const peer = join(root, "peer");
  git(root, "clone", origin, peer);
  const second = commit(peer, "two");
  git(peer, "push");
  await call({ action: "fetch", version: (await call()).version });
  const behind = await call();
  expect(behind).toMatchObject({ ahead: 0, behind: 1 });
  expect(readFileSync(join(cwd, "file.txt"), "utf8")).toBe("one");
  writeFileSync(join(cwd, "file.txt"), "manual");
  await call({ action: "pull", version: behind.version }, 409);
  expect(readFileSync(join(cwd, "file.txt"), "utf8")).toBe("manual");
  writeFileSync(join(cwd, "file.txt"), "one");
  await call({ action: "pull", version: (await call()).version });
  expect(git(cwd, "rev-parse", "HEAD")).toBe(second);
  const stale = await call();
  const third = commit(cwd, "local");
  await call({ action: "push", version: stale.version }, 409);
  expect((await call()).ahead).toBe(1);
  const remoteHead = commit(peer, "peer");
  git(peer, "push");
  await call({ action: "push", version: (await call()).version }, 409);
  await call({ action: "pull", version: (await call()).version }, 409);
  expect(git(cwd, "rev-parse", "HEAD")).toBe(third);
  expect(git(origin, "rev-parse", "main")).toBe(remoteHead);
  expect(await call()).toMatchObject({ ahead: 1, behind: 1 });
});

it("rejects untracked files before pulling even when the user's status hides them", async () => {
  git(cwd, "config", "status.showUntrackedFiles", "no");
  mkdirSync(join(cwd, ".claude"));
  writeFileSync(join(cwd, ".claude", "local.json"), "{}");
  const result = await call({ action: "pull", version: (await call()).version }, 409);
  expect(result.error).toContain("未跟踪");
});

it("refuses changed destinations, mirror pushes, detached HEAD and ambiguous push targets", async () => {
  const old = await call();
  git(cwd, "remote", "set-url", "--push", "origin", join(root, "other.git"));
  await call({ action: "push", version: old.version }, 409);
  git(cwd, "remote", "set-url", "--push", "--add", "origin", origin);
  await call({ action: "push", version: (await call()).version }, 409);
  git(cwd, "config", "--unset-all", "remote.origin.pushurl");
  git(cwd, "config", "remote.origin.mirror", "true");
  await call({ action: "push", version: (await call()).version }, 409);
  git(cwd, "config", "--unset", "remote.origin.mirror");
  git(cwd, "switch", "--detach");
  await call({ action: "push", version: (await call()).version }, 409);
  expect(git(origin, "branch", "--list")).toBe("");
});

it("keeps remote credentials out of responses and rejects invalid remote names", async () => {
  git(cwd, "remote", "set-url", "origin", "https://bot:dummy-secret@github.com/team/repo.git?key=private");
  const state = await call();
  expect(JSON.stringify(state)).not.toMatch(/dummy-secret|key=private/);
  await call({ action: "push", version: state.version, remote: "--all" }, 400);
  await call({ action: "push", version: state.version, remote: "missing" }, 409);
});

it("uses GitHub CLI with the exact published head, returns a draft link and prevents duplicate PRs", async () => {
  git(cwd, "remote", "set-url", "origin", "git@github.com:team/repo.git");
  git(cwd, "switch", "-c", "feature/demo");
  const state = await call();
  expect(state.github).toBe("team/repo");
  const gh = vi.spyOn(runner, "runGithub");
  const answer = (value: unknown) => ({ ok: true, out: JSON.stringify(value) });
  gh.mockResolvedValue(answer({ object: { sha: "stale" } }));
  const request = {
    action: "createPr",
    version: state.version,
    base: "main",
    title: "变更",
    body: "hello\nworld",
    draft: true,
  };
  await call(request, 409);
  expect(gh).toHaveBeenCalledTimes(1);
  const link = { number: 17, title: "变更", draft: true, base: { ref: "main" } };
  gh.mockResolvedValueOnce(answer({ object: { sha: state.head } }))
    .mockResolvedValueOnce(answer([]))
    .mockResolvedValueOnce(answer(link));
  const result = await call(request);
  expect(result.pr.url).toBe("https://github.com/team/repo/pull/17");
  expect(gh.mock.calls[3][1]).toContain("repos/team/repo/pulls");
  expect(JSON.parse(gh.mock.calls[3][2]!)).toEqual({
    head: "feature/demo",
    base: "main",
    title: "变更",
    body: "hello\nworld",
    draft: true,
  });
  gh.mockResolvedValueOnce(answer({ object: { sha: state.head } })).mockResolvedValueOnce(answer([link]));
  expect((await call(request)).pr.number).toBe(17);
  expect(gh).toHaveBeenCalledTimes(6);
  await call({ ...request, base: "feature/demo" }, 409);
  gh.mockResolvedValueOnce(answer([link]));
  expect((await call({ action: "listPr", version: state.version })).pulls[0].number).toBe(17);
});

it("checks out a fetched branch and respects a differently named upstream on push", async () => {
  await call({ action: "push", version: (await call()).version });
  const peer = join(root, "peer");
  git(root, "clone", origin, peer);
  git(peer, "switch", "-c", "feature/中文");
  const incoming = commit(peer, "incoming");
  git(peer, "push", "origin", "HEAD");
  await call({ action: "fetch", version: (await call()).version });
  const refs = await call();
  expect(refs.branches).toContain("feature/中文");
  await call({ action: "checkout", version: refs.version, branch: "feature/中文" });
  expect(git(cwd, "rev-parse", "HEAD")).toBe(incoming);
  git(cwd, "branch", "-m", "local-name");
  const outgoing = commit(cwd, "from local");
  const tracked = await call();
  expect(tracked).toMatchObject({ target: "feature/中文", upstream: "origin/feature/中文", ahead: 1 });
  await call({ action: "push", version: tracked.version });
  expect(git(origin, "rev-parse", "feature/中文")).toBe(outgoing);
  expect(git(origin, "branch", "--list", "local-name")).toBe("");
});

it("can add a remote without contacting it and keeps secrets out of repository configuration", async () => {
  git(cwd, "remote", "remove", "origin");
  expect((await call(undefined, 200, "")).remotes).toEqual([]);
  await call({ action: "add", url: "https://user:password@github.com/team/demo.git" }, 409);
  expect(git(cwd, "remote")).toBe("");
  await call({ action: "add", url: "ssh://git@github.com/team/demo.git" });
  const state = await call();
  expect(state.github).toBe("team/demo");
  const gh = vi.spyOn(runner, "runGithub").mockResolvedValue({ ok: false, out: "401 Authorization failed" });
  const error = await call({ action: "listPr", version: state.version }, 409);
  expect(error.error).toContain("gh auth login");
  expect(gh).toHaveBeenCalledOnce();
});

it("keeps ignored local configuration when the remote starts tracking that file", async () => {
  writeFileSync(join(cwd, ".gitignore"), "local.env\n");
  git(cwd, "add", ".gitignore");
  git(cwd, "commit", "-qm", "ignore local settings");
  await call({ action: "push", version: (await call()).version });
  const peer = join(root, "peer");
  git(root, "clone", origin, peer);
  writeFileSync(join(peer, "local.env"), "tracked");
  git(peer, "add", "-f", "local.env");
  git(peer, "commit", "-qm", "add example");
  git(peer, "push");
  writeFileSync(join(cwd, "local.env"), "my local configuration");
  await call({ action: "pull", version: (await call()).version }, 409);
  expect(readFileSync(join(cwd, "local.env"), "utf8")).toBe("my local configuration");
});

it("blocks a concurrent branch switch until the remote request releases the worktree", async () => {
  git(cwd, "remote", "set-url", "origin", "git@github.com:team/repo.git");
  git(cwd, "branch", "other");
  const state = await call();
  const gate = Promise.withResolvers<void>();
  const gh = vi.spyOn(runner, "runGithub").mockImplementation(async () => {
    await gate.promise;
    return { ok: true, out: "[]" };
  });
  const pending = call({ action: "listPr", version: state.version });
  const other = () =>
    handleUniversal(
      authedRequest("http://localhost/api/universal/git/action", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd, action: "switch", value: "other" }),
      }),
    );
  try {
    await vi.waitFor(() => expect(gh).toHaveBeenCalled());
    expect((await other())?.status).toBe(409);
    expect(git(cwd, "branch", "--show-current")).toBe("main");
  } finally {
    gate.resolve();
    await pending;
  }
  expect((await other())?.status).toBe(200);
});
