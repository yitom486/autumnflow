import { executeRemote, inspectRemote, remoteCommand, remoteName } from "../git-remote";
import { terminalUsesDirectory } from "./terminal";
import { listWorktrees, manageWorktree } from "../git-worktrees";
import { lstat } from "node:fs/promises";
/**
 * /api/universal/git/* — workspace git inspection for the "view code changes" UI.
 * Same trust level as the fs/terminal client capabilities (local dev tool).
 * Guards: cwd must exist + be a git repo; file must stay inside cwd;
 * outputs are byte-capped.
 */
import { createMiddleware } from "hono/factory";
import { Hono } from "hono";
import { z } from "zod";
import { json, jsonBody, optStr } from "./shared";
import { errorMessage } from "../errors";
import {
  runGit,
  resolveRepo,
  parsePorcelain,
  parseNumstatZ,
  countUntrackedFileLines,
  repoRelative,
  readTextFile,
} from "../git";
import { createHash } from "node:crypto";
import * as path from "node:path";
export type { GitFileChange } from "../git";
const fileOpBody = z.looseObject({ cwd: optStr, file: optStr });

export const gitRouter = new Hono();

// The UI can be open in several windows. Keep branch switches, index changes
// and network operations on one worktree mutually exclusive across those windows.
type Worktree = { Variables: { body: { cwd?: string | null }; repo: string } };
const gitJobs = new Set<string>();

type GitStatusMode = "all" | "tree";
interface CachedGitStatus {
  readonly expiresAt: number;
  readonly payload: {
    ok: true;
    repo: string;
    branch: string;
    files: ReturnType<typeof parsePorcelain>;
    truncated: boolean;
  };
}
interface CachedGitNumstat {
  readonly expiresAt: number;
  readonly payload: {
    ok: true;
    repo: string;
    branch: string;
    totalFiles: number;
    totalAdditions: number;
    totalDeletions: number;
    truncated: boolean;
    files: Array<{
      path: string;
      status: string;
      additions: number;
      deletions: number;
      binary: boolean;
    }>;
  };
}
const TREE_STATUS_CACHE_TTL_MS = 800;
const gitStatusInFlight = new Map<string, Promise<CachedGitStatus["payload"] | { ok: false; error: string }>>();
const gitTreeStatusCache = new Map<string, CachedGitStatus>();
const gitNumstatInFlight = new Map<string, Promise<CachedGitNumstat["payload"] | { ok: false; error: string }>>();
const gitNumstatCache = new Map<string, CachedGitNumstat>();

export function invalidateGitStatusCache(repo?: string): void {
  if (!repo) {
    gitTreeStatusCache.clear();
    gitNumstatCache.clear();
    return;
  }
  gitTreeStatusCache.delete(`${repo}::tree`);
  gitNumstatCache.delete(repo);
}

const reserveWorktree = createMiddleware<Worktree>(async (c, next) => {
  const { repo, error } = await resolveRepo(c.get("body").cwd ?? "");
  if (!repo) return json({ ok: false, error }, 400);
  if (gitJobs.has(repo)) return json({ ok: false, error: "此工作树正在处理 Git 操作，请稍后重试。" }, 409);
  gitJobs.add(repo);
  c.set("repo", repo);
  try {
    await next();
  } finally {
    invalidateGitStatusCache(repo);
    gitJobs.delete(repo);
  }
});

gitRouter.get("/remote", async (c) => {
  const { repo, error } = await resolveRepo(c.req.query("cwd") ?? "");
  if (!repo) return json({ ok: false, error }, 400);
  const remote = c.req.query("remote");
  if (remote && !remoteName.safeParse(remote).success) return json({ ok: false, error: "远程名无效" }, 400);
  try {
    return json({ ok: true, ...(await inspectRemote(repo, remote)) });
  } catch (err) {
    return json({ ok: false, error: errorMessage(err) }, 409);
  }
});

gitRouter.post("/remote", jsonBody(remoteCommand), reserveWorktree, async (c) => {
  const command = c.get("body");
  const repo = c.get("repo");
  try {
    return json({ ok: true, ...(await executeRemote(repo, command)) });
  } catch (err) {
    return json({ ok: false, error: errorMessage(err) }, 409);
  }
});

gitRouter.post("/stage", jsonBody(fileOpBody), reserveWorktree, async (c) => {
  const repo = c.get("repo");
  const target = repoRelative(repo, c.get("body").file ?? "");
  if (!target) return json({ ok: false, error: "file 必须位于仓库内" }, 400);
  const stat = await lstat(target.abs).catch(() => null);
  if (stat?.isDirectory()) return json({ ok: false, error: "请选择单个文件" }, 400);
  const result = await runGit(repo, ["add", "--", target.rel]);
  return result.ok ? json({ ok: true }) : json({ ok: false, error: result.out || "git add 失败" }, 500);
});

gitRouter.get("/status", async (c) => {
  const resolved = await resolveRepo(c.req.query("cwd") || "");
  if (!resolved.repo) return json({ ok: false, error: resolved.error }, 400);
  const repo = resolved.repo;
  const mode: GitStatusMode = c.req.query("mode") === "tree" ? "tree" : "all";
  const key = `${repo}::${mode}`;

  if (mode === "tree") {
    const cached = gitTreeStatusCache.get(key);
    if (cached && Date.now() < cached.expiresAt) {
      return json(cached.payload);
    }
  }

  let pending = gitStatusInFlight.get(key);
  if (!pending) {
    const untrackedFlag = mode === "tree" ? "-unormal" : "-uall";
    pending = (async () => {
      const [branch, porcelain] = await Promise.all([
        runGit(repo, ["--no-optional-locks", "symbolic-ref", "--quiet", "HEAD"]),
        runGit(repo, ["--no-optional-locks", "status", "--porcelain=v1", "-z", untrackedFlag]),
      ]);
      if (!porcelain.ok) {
        return { ok: false as const, error: porcelain.out.slice(0, 300) || "git status 失败" };
      }
      const files = parsePorcelain(porcelain.out);
      const payload = {
        ok: true as const,
        repo,
        branch: branch.ok ? branch.out.trim().replace(/^refs\/heads\//, "") : "HEAD",
        files: files.slice(0, 500),
        truncated: !!porcelain.truncated || files.length > 500,
      };
      if (mode === "tree") {
        gitTreeStatusCache.set(key, {
          expiresAt: Date.now() + TREE_STATUS_CACHE_TTL_MS,
          payload,
        });
      }
      return payload;
    })();
    gitStatusInFlight.set(key, pending);
    pending.finally(() => {
      if (gitStatusInFlight.get(key) === pending) {
        gitStatusInFlight.delete(key);
      }
    });
  }

  const result = await pending;
  return result.ok ? json(result) : json(result, 500);
});

const NUMSTAT_MAX_FILES = 300;
const NUMSTAT_MAX_UNTRACKED_COUNT = 40;

gitRouter.get("/numstat", async (c) => {
  const rawCwd = c.req.query("cwd") || "";
  const resolved = await resolveRepo(rawCwd);
  if (!resolved.repo) {
    if (resolved.error === "该目录不是 git 仓库") {
      return json({
        ok: true,
        isGitRepo: false,
        repo: null,
        branch: "",
        totalFiles: 0,
        totalAdditions: 0,
        totalDeletions: 0,
        truncated: false,
        files: [],
      });
    }
    return json({ ok: false, error: resolved.error }, 400);
  }
  const repo = resolved.repo;

  const cached = gitNumstatCache.get(repo);
  if (cached && Date.now() < cached.expiresAt) {
    return json(cached.payload);
  }

  let pending = gitNumstatInFlight.get(repo);
  if (!pending) {
    pending = (async () => {
      const [branch, porcelain, headCheck] = await Promise.all([
        runGit(repo, ["--no-optional-locks", "symbolic-ref", "--quiet", "HEAD"]),
        runGit(repo, ["--no-optional-locks", "status", "--porcelain=v1", "-z", "-uall"]),
        runGit(repo, ["--no-optional-locks", "rev-parse", "--verify", "--quiet", "HEAD"]),
      ]);
      if (!porcelain.ok) {
        return { ok: false as const, error: porcelain.out.slice(0, 300) || "git status 失败" };
      }

      const statusEntries = parsePorcelain(porcelain.out);
      const hasHead = headCheck.ok && Boolean(headCheck.out.trim());
      const numstatByPath = new Map<string, { additions: number; deletions: number; binary: boolean }>();

      if (hasHead) {
        const diff = await runGit(repo, ["--no-optional-locks", "diff", "--numstat", "-z", "HEAD"]);
        if (diff.ok) {
          for (const [p, entry] of parseNumstatZ(diff.out)) {
            numstatByPath.set(p, {
              additions: entry.additions,
              deletions: entry.deletions,
              binary: entry.binary,
            });
          }
        }
      } else {
        const [stagedDiff, workDiff] = await Promise.all([
          runGit(repo, ["--no-optional-locks", "diff", "--cached", "--numstat", "-z"]),
          runGit(repo, ["--no-optional-locks", "diff", "--numstat", "-z"]),
        ]);
        for (const out of [stagedDiff.ok ? stagedDiff.out : "", workDiff.ok ? workDiff.out : ""]) {
          for (const [p, entry] of parseNumstatZ(out)) {
            const prev = numstatByPath.get(p);
            if (prev) {
              prev.additions += entry.additions;
              prev.deletions += entry.deletions;
              prev.binary = prev.binary || entry.binary;
            } else {
              numstatByPath.set(p, {
                additions: entry.additions,
                deletions: entry.deletions,
                binary: entry.binary,
              });
            }
          }
        }
      }

      // Count lines for untracked text files (bounded so giant untracked trees stay fast).
      const untracked = statusEntries.filter((f) => f.status === "?").slice(0, NUMSTAT_MAX_UNTRACKED_COUNT);
      if (untracked.length > 0) {
        await Promise.all(
          untracked.map(async (entry) => {
            if (numstatByPath.has(entry.path)) return;
            const counted = await countUntrackedFileLines(repo, entry.path);
            numstatByPath.set(entry.path, {
              additions: counted.additions,
              deletions: 0,
              binary: counted.binary,
            });
          }),
        );
      }

      let totalAdditions = 0;
      let totalDeletions = 0;
      const files: CachedGitNumstat["payload"]["files"] = [];
      for (const entry of statusEntries) {
        const stat = numstatByPath.get(entry.path) ?? { additions: 0, deletions: 0, binary: false };
        totalAdditions += stat.additions;
        totalDeletions += stat.deletions;
        if (files.length < NUMSTAT_MAX_FILES) {
          files.push({
            path: entry.path,
            status: entry.status,
            additions: stat.additions,
            deletions: stat.deletions,
            binary: stat.binary,
          });
        }
      }

      const payload: CachedGitNumstat["payload"] = {
        ok: true,
        repo,
        branch: branch.ok ? branch.out.trim().replace(/^refs\/heads\//, "") : "HEAD",
        totalFiles: statusEntries.length,
        totalAdditions,
        totalDeletions,
        truncated: !!porcelain.truncated || statusEntries.length > NUMSTAT_MAX_FILES,
        files,
      };
      gitNumstatCache.set(repo, {
        expiresAt: Date.now() + TREE_STATUS_CACHE_TTL_MS,
        payload,
      });
      return payload;
    })();
    gitNumstatInFlight.set(repo, pending);
    pending.finally(() => {
      if (gitNumstatInFlight.get(repo) === pending) {
        gitNumstatInFlight.delete(repo);
      }
    });
  }

  const result = await pending;
  return result.ok ? json(result) : json(result, 500);
});

gitRouter.post("/unstage", jsonBody(fileOpBody), reserveWorktree, async (c) => {
  const { file } = c.get("body");
  const repo = c.get("repo");
  const t = repoRelative(repo, file || "");
  if (!t) return json({ ok: false, error: "路径无效" }, 400);
  const head = await runGit(repo, ["rev-parse", "--verify", "HEAD"]);
  const status = await runGit(repo, ["status", "--porcelain=v1", "-z", "-uno"]);
  const entry = status.ok && parsePorcelain(status.out).find((f) => f.path === t.rel);
  if (!entry || !entry.staged) return json({ ok: false, error: "暂存区已变化，请刷新" }, 409);
  const paths = entry.index === "R" && entry.original ? [t.rel, entry.original] : [t.rel];
  const result = await runGit(repo, [...(head.ok ? ["restore", "--staged"] : ["rm", "--cached"]), "--", ...paths]);
  return result.ok ? json({ ok: true }) : json({ ok: false, error: result.out }, 409);
});

const digest = (text: string) => createHash("sha256").update(text).digest("hex");

// A branch switch can leave both the commit and the staged diff unchanged.
// --revs-only returns an empty string before the first commit.
async function readHead(repo: string) {
  const [ref, revision] = await Promise.all([
    runGit(repo, ["symbolic-ref", "--quiet", "HEAD"]),
    runGit(repo, ["rev-parse", "--revs-only", "HEAD"]),
  ]);
  const head = revision.out.trim();
  if (!revision.ok || revision.truncated || ref.truncated || (!ref.ok && (ref.out || !head))) return null;
  return { branch: ref.ok ? ref.out.trim().replace(/^refs\/heads\//, "") : "HEAD", head };
}

async function readIndex(repo: string) {
  const [target, diff] = await Promise.all([
    readHead(repo),
    runGit(repo, ["diff", "--cached", "--no-ext-diff", "--no-textconv", "--raw", "--no-abbrev", "-z"]),
  ]);
  return {
    branch: target?.branch ?? null,
    index: target && diff.ok && diff.out && !diff.truncated ? digest(JSON.stringify([repo, target, diff.out])) : null,
  };
}

async function readDiff(repo: string, rel: string, scope: string) {
  const args = scope === "staged" ? ["--cached"] : scope === "working" ? [] : ["HEAD"];
  const diff = await runGit(repo, [
    "diff",
    "--no-ext-diff",
    "--no-color",
    "--no-textconv",
    "--no-renames",
    "--full-index",
    "-U3",
    ...args,
    "--",
    rel,
  ]);
  const [header, ...parts] = diff.out.split(/(?=^@@ -\d)/m);
  const hunks =
    diff.ok && !diff.truncated && !/^(new file|deleted file|old mode|new mode)/m.test(header)
      ? parts.map((part, i) => ({
          id: digest(header + part),
          label: part.split("\n")[0],
          number: i + 1,
          patch: header + part,
        }))
      : [];
  return { diff, hunks };
}

// Only issue a restore token for a complete, readable text diff (including
// deletions). Use the same read path for review and for the final check.
async function inspectFile(repo: string, target: { rel: string; abs: string }, scope: string) {
  const { rel } = target;
  const working = scope === "working";
  const fileState = async () => {
    try {
      const stat = await lstat(target.abs, { bigint: true });
      return stat.isFile() ? [stat.ino, stat.ctimeNs, stat.mtimeNs, stat.size, stat.mode].join(":") : null;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === "ENOENT" ? "deleted" : null;
    }
  };
  const start = working ? await fileState() : null;
  const blob = async (ref: string) => {
    const res = await runGit(repo, ["show", ref + ":" + rel]);
    return res.ok ? res : null;
  };
  const [a, b, { diff, hunks }, head] = await Promise.all([
    blob(scope === "working" ? "" : "HEAD"),
    scope === "staged" ? blob("") : readTextFile(repo, rel),
    readDiff(repo, rel, scope),
    working ? readHead(repo) : null,
  ]);
  const before = a?.out ?? null,
    after = typeof b === "string" ? b : (b?.out ?? null);
  const binary = !!(before?.includes("\0") || after?.includes("\0") || /^Binary files /m.test(diff.out));
  const omitted = scope !== "staged" && b === null ? await lstat(target.abs).catch(() => null) : null;
  const truncated = !!(omitted || a?.truncated || (typeof b !== "string" && b?.truncated) || diff.truncated);
  const unified = diff.ok && diff.out.trim() ? diff.out : null;
  const restoreSnapshot =
    head &&
    start &&
    a &&
    unified &&
    !binary &&
    !truncated &&
    (start === "deleted" ? after === null : after !== null) &&
    start === (await fileState())
      ? digest(JSON.stringify([repo, head, rel, start, before, after, unified]))
      : null;
  return {
    ok: true,
    repo,
    file: rel,
    restoreSnapshot,
    binary,
    truncated,
    before: binary ? null : before,
    after: binary ? null : after,
    unified: binary ? null : unified,
    hunks: binary || truncated ? [] : hunks.map(({ id, label, number }) => ({ id, label, number })),
  };
}

gitRouter.get("/file", async (c) => {
  const { repo, error } = await resolveRepo(c.req.query("cwd") || "");
  if (!repo) return json({ ok: false, error }, 400);
  const target = repoRelative(repo, c.req.query("file") || "");
  if (!target) return json({ ok: false, error: "路径无效" }, 400);
  const scope = c.req.query("scope") || "all";
  return json(await inspectFile(repo, target, scope));
});

gitRouter.post(
  "/restore",
  jsonBody(fileOpBody.extend({ snapshot: z.string().optional() })),
  reserveWorktree,
  async (c) => {
    const { file, snapshot } = c.get("body");
    const repo = c.get("repo");
    const target = repoRelative(repo, file ?? "");
    if (!target) return json({ ok: false, error: "路径无效" }, 400);
    if (!snapshot || (await inspectFile(repo, target, "working")).restoreSnapshot !== snapshot)
      return json({ ok: false, error: "文件、暂存区或分支已变化，请重新审查后再放弃修改" }, 409);
    const result = await runGit(repo, ["restore", "--worktree", "--", target.rel]);
    return result.ok ? json({ ok: true }) : json({ ok: false, error: result.out || "git restore 失败" }, 409);
  },
);

gitRouter.post(
  "/hunk",
  jsonBody(
    z.object({ cwd: z.string(), file: z.string(), id: z.string(), action: z.enum(["stage", "unstage", "restore"]) }),
  ),
  reserveWorktree,
  async (c) => {
    const { file, id, action } = c.get("body");
    const repo = c.get("repo");
    const t = repoRelative(repo, file);
    if (!t) return json({ ok: false, error: "路径无效" }, 400);
    const { hunks } = await readDiff(repo, t.rel, action === "unstage" ? "staged" : "working");
    const hunk = hunks.find((h) => h.id === id);
    if (!hunk) return json({ ok: false, error: "差异已变化，请刷新后重试" }, 409);
    const res = await runGit(
      repo,
      [
        "apply",
        "--whitespace=nowarn",
        ...(action !== "restore" ? ["--cached"] : []),
        ...(action !== "stage" ? ["--reverse"] : []),
        "-",
      ],
      hunk.patch,
    );
    return res.ok ? json({ ok: true }) : json({ ok: false, error: res.out }, 409);
  },
);

// Read-only endpoints: any other method is a 405 (not a generic 404).
gitRouter.all("/status", () => json({ ok: false, error: "method not allowed" }, 405));
gitRouter.all("/file", () => json({ ok: false, error: "method not allowed" }, 405));

gitRouter.get("/workspace", async (c) => {
  const { repo, error } = await resolveRepo(c.req.query("cwd") || "");
  if (!repo) return json({ ok: false, error }, 400);
  const [index, worktrees, [branches, log, stash, remote]] = await Promise.all([
    readIndex(repo),
    listWorktrees(repo).catch((err: unknown) => errorMessage(err)),
    Promise.all(
      [
        ["branch", "--list", "--format=%(refname:short)"],
        ["log", "--graph", "--format=%h %s · %an", "--decorate=short", "-50", "--all"],
        ["stash", "list", "--format=%H%x09%gs"],
        ["remote", "get-url", "origin"],
      ].map((args) => runGit(repo, args)),
    ),
  ]);
  const github =
    remote.ok &&
    remote.out.trim().match(/^(?:git@github\.com:|https:\/\/github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?$/i);
  return json({
    ok: true,
    branches: branches.ok ? branches.out.split("\n").filter(Boolean) : [],
    worktrees: typeof worktrees === "string" ? [] : worktrees,
    worktreeError: typeof worktrees === "string" ? worktrees : null,
    log: log.ok ? log.out : "",
    stashes: stash.ok
      ? stash.out
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((s) => ({ id: s.slice(0, s.indexOf("\t")), label: s.slice(s.indexOf("\t") + 1) }))
      : [],
    github: github ? github[1] : null,
    ...index,
  });
});

gitRouter.post(
  "/worktree",
  jsonBody(
    z.object({
      cwd: z.string(),
      operation: z.enum(["lock", "unlock", "remove"]),
      snapshot: z.string().regex(/^[a-f0-9]{64}$/),
    }),
  ),
  reserveWorktree,
  async (c) => {
    const { operation, snapshot } = c.get("body");
    try {
      return json({
        ok: true,
        message: await manageWorktree(c.get("repo"), snapshot, operation, gitJobs, terminalUsesDirectory),
      });
    } catch (err) {
      return json({ ok: false, error: errorMessage(err) }, 409);
    }
  },
);

gitRouter.post(
  "/action",
  jsonBody(
    z.object({
      cwd: z.string(),
      action: z.enum(["commit", "branch", "switch", "worktree", "worktree-existing", "stash", "apply", "merge"]),
      value: z.string().trim().max(5000),
      index: z.string().optional(),
    }),
  ),
  reserveWorktree,
  async (c) => {
    const { action, value, index } = c.get("body");
    const repo = c.get("repo");
    const invalid = (error: string) => json({ ok: false, error }, 409);
    if (!value || value.includes("\0")) return invalid("请输入名称或提交说明");
    let args: string[];
    let success: string | undefined;
    let worktreePath: string | undefined;
    if (action === "commit") {
      if (!index || (await readIndex(repo)).index !== index)
        return invalid("分支、HEAD 或暂存区已变化，请刷新并重新审查");
      args = ["commit", "-m", value];
    } else if (action === "stash") {
      args = ["stash", "push", "-m", value];
    } else if (action === "apply") {
      const list = await runGit(repo, ["stash", "list", "--format=%H"]);
      if (!list.ok || !/^[0-9a-f]{40,64}$/.test(value) || !list.out.split("\n").includes(value))
        return invalid("暂存记录不存在");
      args = ["stash", "apply", value];
    } else {
      if (
        value.startsWith("-") ||
        value.startsWith("@{") ||
        !(await runGit(repo, ["check-ref-format", "refs/heads/" + value])).ok
      )
        return invalid("分支名无效");
      if (action === "worktree" || action === "worktree-existing") {
        const existing = action === "worktree-existing";
        const found = await runGit(repo, ["show-ref", "--verify", "--quiet", "refs/heads/" + value]);
        if (existing !== found.ok)
          return invalid(existing ? "本地分支不存在" : "分支已存在，请从本地分支列表创建工作树");
        if (!(await runGit(repo, ["rev-parse", "--verify", existing ? "refs/heads/" + value : "HEAD"])).ok)
          return invalid("请先完成首次提交");

        const folder =
          path.basename(repo) + "-" + value.replace(/[^a-zA-Z0-9_.-]/g, "-") + "-" + digest(value).slice(0, 6);
        worktreePath = path.resolve(repo, "..", folder);
        success = "已在独立工作树中检出 " + value + "，可打开终端或新建会话。";
        args = existing
          ? ["worktree", "add", "--", "../" + folder, value]
          : ["worktree", "add", "-b", value, "--", "../" + folder, "HEAD"];
      } else if (action === "branch") args = ["switch", "--no-overwrite-ignore", "-c", value];
      else {
        if (!(await runGit(repo, ["show-ref", "--verify", "--quiet", "refs/heads/" + value])).ok)
          return invalid("请选择现有本地分支");
        args =
          action === "merge"
            ? ["merge", "--ff-only", "--no-overwrite-ignore", "refs/heads/" + value]
            : ["switch", "--no-overwrite-ignore", "--", value];
      }
    }
    const result = await runGit(repo, args, undefined, args[0] === "worktree" ? 60_000 : 15_000);
    return result.ok
      ? json({
          ok: true,
          message: success ?? result.out.trim(),
          ...(worktreePath ? { worktreePath } : {}),
        })
      : invalid(result.out || "Git 操作未完成，请刷新后核对状态");
  },
);
