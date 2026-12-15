import { createHash } from "node:crypto";
import * as path from "node:path";
import { lstat } from "node:fs/promises";
import { resolveRepo, runGit } from "./git";
import { parseWslCwd, wslUncFromLinux } from "./wsl";

// Never accept a directory supplied by a mutation. Resolve the exact Git record again
// so a changed branch, commit or lock invalidates a previous confirmation.
export async function listWorktrees(repo: string) {
  const result = await runGit(repo, ["worktree", "list", "--porcelain", "-z"]);
  if (!result.ok || result.truncated) throw new Error("无法读取完整的工作树列表，请检查 Git 版本和仓库状态");
  const wsl = process.platform === "win32" ? parseWslCwd(repo) : null;
  return result.out
    .split("\0\0")
    .filter(Boolean)
    .map((record, index) => {
      const fields = record.split("\0");
      const value = (name: string) => fields.find((f) => f.startsWith(name + " "))?.slice(name.length + 1);
      const raw = value("worktree");
      if (!raw) throw new Error("工作树路径缺失");
      const dir = path.normalize(wsl ? wslUncFromLinux(wsl.distro, raw) : raw);
      const head = value("HEAD") ?? "";
      return {
        dir,
        head,
        current: path.relative(repo, dir) === "",
        main: index === 0,
        branch: value("branch")?.replace(/^refs\/heads\//, "") ?? "HEAD",
        detached: fields.includes("detached"),
        bare: fields.includes("bare"),
        locked: fields.includes("locked") || value("locked") != null,
        reason: value("locked") ?? value("prunable") ?? "",
        prunable: fields.includes("prunable") || value("prunable") != null,
        snapshot: createHash("sha256").update(record).digest("hex"),
      };
    });
}

export async function manageWorktree(
  repo: string,
  snapshot: string,
  operation: "lock" | "unlock" | "remove",
  jobs: Set<string>,
  terminalUsesDirectory: (dir: string) => Promise<boolean>,
) {
  const entry = (await listWorktrees(repo)).find((tree) => tree.snapshot === snapshot);
  if (!entry) throw new Error("工作树状态已变化，请刷新后重试");
  const { dir, main, current, bare, detached, locked, prunable } = entry;
  if (main || current || bare || prunable) throw new Error("无法管理主工作树、当前工作树或失效路径");
  if (locked !== (operation === "unlock")) throw new Error(locked ? "请先解锁工作树" : "工作树未锁定");
  if (jobs.has(dir)) throw new Error("目标工作树正忙，请稍后重试");
  jobs.add(dir);
  try {
    const target = process.platform === "win32" ? (parseWslCwd(dir)?.linuxPath ?? dir) : dir;
    if (operation === "remove") {
      if (detached) throw new Error("请先将分离的 HEAD 保存到分支");
      const stat = await lstat(dir);
      const actual = await resolveRepo(dir);
      if (!stat.isDirectory() || !actual.repo || path.relative(dir, actual.repo) !== "")
        throw new Error("工作树路径已变化，请刷新后重试");
      // git worktree remove alone allows ignored files, including local .env files.
      const check = await runGit(dir, [
        "status",
        "--porcelain=v1",
        "-z",
        "--ignored=matching",
        "-uall",
        "--ignore-submodules=none",
      ]);
      if (!check.ok || check.out || check.truncated)
        throw new Error("工作树包含变更、未跟踪或忽略的文件，无法安全移除");
      if (await terminalUsesDirectory(dir))
        throw new Error("工作树仍有终端会话，请先结束对应的 shell 或命令。已断开的 shell 最多保留 3 分钟。");
    }
    const result = await runGit(repo, ["worktree", operation, "--", target], undefined, 45_000);
    if (!result.ok) throw new Error(result.out || "工作树操作失败");
    return { lock: "工作树已锁定", unlock: "工作树已解锁", remove: "工作树已移除，分支已保留" }[operation];
  } finally {
    jobs.delete(dir);
  }
}
