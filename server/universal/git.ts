import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

import { gitSpawnForCwd, parseWslCwd, wslUncFromLinux, type SpawnPlan } from "./wsl";

export const GIT_MAX_BYTES = 300_000;

/**
 * 跑一条 git 命令。
 *
 * 必须是异步的：spawnSync 会把整个网关的事件循环堵住——文件树在每次文件变动
 * 后都会问一次 git status，智能体提交时会连续写文件，于是 git status 一次次
 * 同步执行，其它请求（回应提问、聊天流）全排在后面，界面就成了"提交中…"卡住。
 */
export function runGit(cwd: string, args: string[], input?: string, timeout = 15_000) {
  const plan = gitSpawnForCwd(process.platform, cwd, ["--literal-pathspecs", ...args], process.cwd());
  return runCommand(plan, input, timeout);
}

// GitHub authentication belongs to the CLI. No tokens are read into the UI.
export function runGithub(cwd: string, args: string[], input?: string) {
  const wsl = process.platform === "win32" ? parseWslCwd(cwd) : null;
  const plan = wsl
    ? {
        shell: "wsl.exe",
        args: ["-d", wsl.distro, "--cd", wsl.linuxPath, "--", "gh", ...args],
        spawnCwd: process.cwd(),
      }
    : { shell: "gh", args, spawnCwd: cwd };
  return runCommand(plan, input, 45_000);
}

function runCommand(
  plan: SpawnPlan,
  input: string | undefined,
  timeout: number,
): Promise<{ ok: boolean; out: string; truncated?: boolean }> {
  return new Promise((resolve) => {
    try {
      const child = spawn(plan.shell, plan.args, {
        cwd: plan.spawnCwd,
        windowsHide: true,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
          GH_PROMPT_DISABLED: "1",
          GH_NO_UPDATE_NOTIFIER: "1",
          GCM_INTERACTIVE: "never",
        },
      });
      let out = "";
      let err = "";
      let truncated = false;
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdin.on("error", () => {});
      child.stdin.end(input);
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ ok, truncated, out: (ok ? out : err || out).slice(0, GIT_MAX_BYTES) });
      };
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {}
        err = "操作超时，请刷新核对结果";
        finish(false);
      }, timeout);
      child.stdout?.on("data", (d) => {
        if (out.length < GIT_MAX_BYTES) out += d;
        else truncated = true;
        if (out.length > GIT_MAX_BYTES) truncated = true;
      });
      child.stderr?.on("data", (d) => {
        if (err.length < GIT_MAX_BYTES) err += d;
      });
      child.on("error", (error) => {
        err = error.message;
        finish(false);
      });
      child.on("close", (code) => finish(code === 0));
    } catch (err) {
      resolve({ ok: false, out: (err as Error).message });
    }
  });
}

export async function resolveRepo(cwd: string): Promise<{ repo?: string; error?: string }> {
  if (!cwd || !fs.existsSync(cwd)) {
    if (
      process.platform === "win32" &&
      String(cwd || "")
        .trim()
        .startsWith("/")
    ) {
      return { error: "cwd 不存在：Windows 网关不认 Linux 路径，WSL 目录请用 \\\\wsl$\\<distro>\\... 形式" };
    }
    return { error: "cwd 不存在" };
  }
  const wsl = process.platform === "win32" ? parseWslCwd(cwd) : null;
  const top = await runGit(cwd, ["rev-parse", "--show-toplevel"]);
  if (!top.ok || !top.out.trim()) return { error: "该目录不是 git 仓库" };
  // WSL 下 rev-parse 吐的是 Linux 路径：映回 UNC，下游 fs 读盘与 prefix 检查才一致。
  const root = wsl ? wslUncFromLinux(wsl.distro, top.out.trim()) : top.out.trim();
  // Normalize Windows separators for reliable prefix checks.
  return { repo: path.normalize(root) };
}

export interface GitFileChange {
  path: string;
  status: string;
  staged: boolean;
  index: string;
  worktree: string;
  original?: string;
  conflict: boolean;
}

export function parsePorcelain(out: string): GitFileChange[] {
  const entries = out.split("\0");
  const changes: GitFileChange[] = [];
  for (let i = 0; i < entries.length - 1; i++) {
    const row = entries[i];
    if (row.length < 4) continue;
    const x = row[0],
      y = row[1],
      conflict = /^(DD|AU|UD|UA|DU|AA|UU)$/.test(row.slice(0, 2));
    const original = "RC".includes(x) || "RC".includes(y) ? entries[++i] : undefined;
    const staged = x !== " " && x !== "?" && !conflict;
    changes.push({
      path: row.slice(3),
      original,
      status: conflict ? "U" : staged ? x : y,
      staged,
      index: staged ? x : "",
      worktree: conflict ? "U" : y.trim(),
      conflict,
    });
  }
  return changes;
}

export async function readTextFile(repo: string, file: string): Promise<string | null> {
  const target = repoRelative(repo, file);
  if (!target) return null;
  try {
    const stat = await fs.promises.lstat(target.abs);
    if (!stat.isFile() || stat.size > GIT_MAX_BYTES || stat.nlink !== 1) return null;
    const real = await fs.promises.realpath(target.abs);
    if (!repoRelative(repo, real) || path.relative(target.abs, real) !== "") return null;
    const buf = await fs.promises.readFile(target.abs);
    if (buf.includes(0)) return null;
    const text = buf.toString("utf8");
    return Buffer.from(text).equals(buf) ? text : null;
  } catch {
    return null;
  }
}

/** Resolve `file` inside `repo`; null when it escapes the repo. */
export function repoRelative(repo: string, file: string): { abs: string; rel: string } | null {
  const abs = path.normalize(path.resolve(repo, file));
  if (
    !file ||
    file.includes("\0") ||
    abs === repo ||
    !abs.startsWith(repo + path.sep) ||
    path
      .relative(repo, abs)
      .split(path.sep)
      .some((s) => s.toLowerCase() === ".git")
  )
    return null;
  return { abs, rel: path.relative(repo, abs).split(path.sep).join("/") };
}
