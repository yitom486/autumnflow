import { executeRemote, inspectRemote, remoteCommand, remoteName } from "../git-remote";
import { parseWslCwd, wslUncFromLinux } from "../wsl";
import { lstat } from "node:fs/promises";
/**
 * /api/universal/git/* — workspace git inspection for the "view code changes" UI.
 * Same trust level as the fs/terminal client capabilities (local dev tool).
 * Guards: cwd must exist + be a git repo; file must stay inside cwd;
 * outputs are byte-capped.
 */
import { createMiddleware } from "hono/factory";
import { Hono, type Context } from "hono";
import { z } from "zod";
import { json, jsonBody, optStr, type BodyEnv } from "./shared";
import { errorMessage } from "../errors";
import { runGit, resolveRepo, parsePorcelain, repoRelative, readTextFile } from "../git";
import { createHash } from "node:crypto";
import * as path from "node:path";
export type { GitFileChange } from "../git";
const fileOpBody = z.looseObject({ cwd: optStr, file: optStr });

/** POST stage/restore share the same shape: {cwd, file} → git <args> -- <rel>. */
function fileOp(gitArgs: string[], label: string) {
  return async (c: Context<BodyEnv<z.infer<typeof fileOpBody>> & Worktree>) => {
    try {
      const body = c.get("body");
      const repo = c.get("repo");
      const target = repoRelative(repo, String(body.file || ""));
      if (!target) return json({ ok: false, error: "file 必须位于仓库内" }, 400);
      const stat = await lstat(target.abs).catch(() => null);
      if (stat?.isDirectory()) return json({ ok: false, error: "请选择单个文件" }, 400);
      const res = await runGit(repo, [...gitArgs, "--", target.rel]);
      if (!res.ok) return json({ ok: false, error: res.out || `${label} 失败` }, 500);
      return json({ ok: true });
    } catch (err: unknown) {
      return json({ ok: false, error: errorMessage(err) || `${label} 失败` }, 400);
    }
  };
}

export const gitRouter = new Hono();

// The UI can be open in several windows. Keep branch switches, index changes
// and network operations on one worktree mutually exclusive across those windows.
type Worktree = { Variables: { body: { cwd?: string | null }; repo: string } };
const gitJobs = new Set<string>();
const reserveWorktree = createMiddleware<Worktree>(async (c, next) => {
  const { repo, error } = await resolveRepo(c.get("body").cwd ?? "");
  if (!repo) return json({ ok: false, error }, 400);
  if (gitJobs.has(repo)) return json({ ok: false, error: "此工作树正在处理 Git 操作，请稍后重试。" }, 409);
  gitJobs.add(repo);
  c.set("repo", repo);
  try {
    await next();
  } finally {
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

gitRouter.post("/stage", jsonBody(fileOpBody), reserveWorktree, fileOp(["add"], "git add"));
gitRouter.post("/restore", jsonBody(fileOpBody), reserveWorktree, fileOp(["restore"], "git restore"));

gitRouter.get("/status", async (c) => {
  const resolved = await resolveRepo(c.req.query("cwd") || "");
  if (!resolved.repo) return json({ ok: false, error: resolved.error }, 400);
  const repo = resolved.repo;
  const branch = await runGit(repo, ["symbolic-ref", "--short", "HEAD"]);
  const porcelain = await runGit(repo, ["status", "--porcelain=v1", "-z", "-uall"]);
  if (!porcelain.ok) return json({ ok: false, error: porcelain.out.slice(0, 300) || "git status 失败" }, 500);
  const files = parsePorcelain(porcelain.out);
  return json({
    ok: true,
    repo,
    branch: branch.ok ? branch.out.trim() : "HEAD",
    files: files.slice(0, 500),
    truncated: !!porcelain.truncated || files.length > 500,
  });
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
async function readDiff(repo: string, rel: string, scope: string) {
  const args = scope === "staged" ? ["--cached"] : scope === "working" ? [] : ["HEAD"];
  const diff = await runGit(repo, [
    "diff",
    "--no-ext-diff",
    "--no-color",
    "--no-textconv",
    "--no-renames",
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
gitRouter.get("/file", async (c) => {
  const { repo, error } = await resolveRepo(c.req.query("cwd") || "");
  if (!repo) return json({ ok: false, error }, 400);
  const target = repoRelative(repo, c.req.query("file") || "");
  if (!target) return json({ ok: false, error: "路径无效" }, 400);
  const scope = c.req.query("scope") || "all";
  const { rel } = target;
  const blob = async (ref: string) => {
    const res = await runGit(repo, ["show", ref + ":" + rel]);
    return res.ok ? res : null;
  };
  const [a, b, { diff, hunks }] = await Promise.all([
    blob(scope === "working" ? "" : "HEAD"),
    scope === "staged" ? blob("") : readTextFile(repo, rel),
    readDiff(repo, rel, scope),
  ]);
  const before = a?.out ?? null,
    after = typeof b === "string" ? b : (b?.out ?? null);
  const binary = !!(before?.includes("\0") || after?.includes("\0") || /^Binary files /m.test(diff.out));
  const omitted = scope !== "staged" && b === null ? await lstat(target.abs).catch(() => null) : null;
  const truncated = !!(omitted || a?.truncated || (typeof b !== "string" && b?.truncated) || diff.truncated);
  const unified = diff.ok && diff.out.trim() ? diff.out : null;
  return json({
    ok: true,
    repo,
    file: rel,
    binary,
    truncated,
    before: binary ? null : before,
    after: binary ? null : after,
    unified: binary ? null : unified,
    hunks: binary || truncated ? [] : hunks.map(({ id, label, number }) => ({ id, label, number })),
  });
});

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
  const [branches, worktrees, log, stash, remote, index] = await Promise.all(
    [
      ["branch", "--list", "--format=%(refname:short)"],
      ["worktree", "list", "--porcelain", "-z"],
      ["log", "--graph", "--format=%h %s · %an", "--decorate=short", "-50", "--all"],
      ["stash", "list", "--format=%H%x09%gs"],
      ["remote", "get-url", "origin"],
      ["diff", "--cached", "--no-ext-diff", "--no-textconv", "--raw", "--no-abbrev", "-z"],
    ].map((args) => runGit(repo, args)),
  );
  const github =
    remote.ok &&
    remote.out.trim().match(/^(?:git@github\.com:|https:\/\/github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?$/i);
  const wsl = process.platform === "win32" ? parseWslCwd(repo) : null;
  return json({
    ok: true,
    branches: branches.ok ? branches.out.split("\n").filter(Boolean) : [],
    worktrees: worktrees.ok
      ? worktrees.out
          .split("\0\0")
          .filter(Boolean)
          .map((group) => {
            const fields = group.split("\0");
            const dir = fields[0].slice(9);
            return {
              dir: wsl ? wslUncFromLinux(wsl.distro, dir) : dir,
              branch: fields.find((f) => f.startsWith("branch refs/heads/"))?.slice(18) ?? "HEAD",
            };
          })
      : [],
    log: log.ok ? log.out : "",
    stashes: stash.ok
      ? stash.out
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((s) => ({ id: s.slice(0, s.indexOf("\t")), label: s.slice(s.indexOf("\t") + 1) }))
      : [],
    github: github ? github[1] : null,
    index: index.ok && index.out && !index.truncated ? digest(index.out) : null,
  });
});

gitRouter.post(
  "/action",
  jsonBody(
    z.object({
      cwd: z.string(),
      action: z.enum(["commit", "branch", "switch", "worktree", "stash", "apply", "merge"]),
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
    if (action === "commit") {
      const current = await runGit(repo, [
        "diff",
        "--cached",
        "--no-ext-diff",
        "--no-textconv",
        "--raw",
        "--no-abbrev",
        "-z",
      ]);
      if (!current.ok || !current.out || current.truncated || digest(current.out) !== index)
        return invalid("暂存区已变化，请刷新并重新审查");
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
      if (action === "worktree") {
        const folder =
          path.basename(repo) + "-" + value.replace(/[^a-zA-Z0-9_.-]/g, "-") + "-" + digest(value).slice(0, 6);
        args = ["worktree", "add", "-b", value, "../" + folder, "HEAD"];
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
    const result = await runGit(repo, args);
    return result.ok
      ? json({ ok: true, message: result.out.trim() })
      : invalid(result.out || "Git 操作未完成，请刷新后核对状态");
  },
);
