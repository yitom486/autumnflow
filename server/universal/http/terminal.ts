/**
 * /api/universal/terminal/* — integrated terminal.
 * - pty/status: lets the UI pick a mode (available=false under Bun/dev →
 *   one-shot exec). The PTY itself is a WebSocket upgrade (see ../pty.ts).
 * - pty/resize: separate POST — WS text frames go to the shell verbatim,
 *   no control frames mixed in (avoids user echo colliding with a protocol).
 * - exec: one-shot command, output streamed back.
 */
import { CommandCapture } from "../shell-integration";
import { Hono } from "hono";
import * as fs from "node:fs";
import * as path from "node:path";
import { z } from "zod";
import { json, jsonBody, optStr } from "./shared";
import { errorMessage } from "../errors";

export const terminalRouter = new Hono();

terminalRouter.get("/pty/status", async () => {
  const { isPtyAvailable, ptyUnavailableReason } = await import("../pty");
  const { resolveInteractiveShell } = await import("../platform/shell");
  const available = isPtyAvailable();
  const shell = resolveInteractiveShell();
  return json({
    ok: true,
    available,
    reason: available ? null : ptyUnavailableReason(),
    shell: shell.shell,
    shellKind: shell.kind,
    shellLabel: shell.label,
  });
});

terminalRouter.post("/pty/end", jsonBody(z.object({ ptyId: z.string().min(1).max(64) })), async (c) => {
  const { ptyId } = c.get("body");
  if (ptyId.startsWith("acp-auth-")) return json({ ok: false, error: "请在认证面板关闭登录会话" }, 400);
  const { endPtySession } = await import("../pty");
  return (await endPtySession(ptyId))
    ? json({ ok: true })
    : json({ ok: false, error: "未确认 shell 退出，请重试" }, 504);
});

const commands = new Map<string, { cwd: string; stop: () => void }>();

export async function terminalUsesDirectory(dir: string) {
  const { activePtyDirectories } = await import("../pty");
  const inside = (cwd: string) => {
    const rel = path.relative(dir, cwd);
    return rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
  };
  return (await activePtyDirectories()).some(inside) ||
    [...commands.values()].some((command) => inside(command.cwd));
}

terminalRouter.post("/cancel", jsonBody(z.object({ id: z.string().min(1) })), async (c) => {
  const stop = commands.get(c.get("body").id)?.stop;
  if (!stop) return json({ ok: false, error: "命令未运行" }, 404);
  stop();
  return json({ ok: true });
});

const numLike = z.union([z.number(), z.string()]).nullish();
const resizeBody = z.looseObject({ ptyId: optStr, cols: numLike, rows: numLike });

terminalRouter.post("/pty/resize", jsonBody(resizeBody), async (c) => {
  try {
    const body = c.get("body");
    const { getPtySession } = await import("../pty");
    const s = getPtySession(String(body.ptyId || ""));
    if (!s) return json({ ok: false, error: "unknown pty session（已退出或未创建）" }, 404);
    s.resize(Number(body.cols), Number(body.rows));
    return json({ ok: true });
  } catch (err: unknown) {
    return json({ ok: false, error: errorMessage(err) || "pty resize 失败" }, 500);
  }
});

// Basic guards only (cwd required + exists + is-dir, non-empty, 8k length cap).
// Every caller must already hold the gateway token (routes.ts auth middleware).
const EXEC_MAX_CHARS = 8000;
const execBody = z.looseObject({ results: z.boolean().optional(), cwd: optStr, command: optStr, id: z.string().min(1).max(96).optional() });

terminalRouter.post("/exec", jsonBody(execBody), async (c) => {
  try {
    const body = c.get("body");
    const cwd = typeof body.cwd === "string" ? body.cwd.trim() : "";
    const cmd = String(body.command || "").trim();
    if (!cmd) return json({ ok: false, error: "command is required" }, 400);
    if (cmd.length > EXEC_MAX_CHARS) {
      return json({ ok: false, error: `command too long (max ${EXEC_MAX_CHARS} chars)` }, 400);
    }

    const { spawn } = await import("node:child_process");
    const { execSpawnForCwd } = await import("../wsl");
    const {
      applyAdaptiveBuildEnv,
      deprioritizeSubprocess,
      wrapCommandForLinuxScope,
    } = await import("../resource-limits");
    // cwd 必须显式给出且存在：不再悄悄回落到 process.cwd()（no-silent-fallbacks.md）。
    if (!cwd) return json({ ok: false, error: "cwd is required" }, 400);
    const targetCwd = path.resolve(cwd);
    let isDir = false;
    try {
      isDir = fs.existsSync(targetCwd) && fs.statSync(targetCwd).isDirectory();
    } catch (err) {
      return json({ ok: false, error: `无法访问工作目录 ${targetCwd}：${(err as Error).message}` }, 400);
    }
    if (!isDir) return json({ ok: false, error: `工作目录不存在或不是目录：${targetCwd}` }, 400);
    // WSL 工作区：UNC 不能做子进程 cwd，改走 wsl.exe --cd（shell 真目录不变）。
    const plan = execSpawnForCwd(process.platform, targetCwd, cmd, process.cwd());
    const id = body.id;
    if (id && commands.has(id)) return json({ ok: false, error: "命令正在执行" }, 409);
    const capture = body.results ? new CommandCapture() : null;
    const scoped = wrapCommandForLinuxScope(plan.shell, plan.args, {
      label: "AutumnFlow Terminal Exec",
    });
    const proc = spawn(scoped.command, scoped.args, {
      detached: process.platform !== "win32",
      cwd: plan.spawnCwd,
      env: applyAdaptiveBuildEnv({ ...process.env, TERM: "xterm-256color" }),
      windowsHide: true,
    });
    deprioritizeSubprocess(proc.pid);

    proc.stdin.end();
    let cancelled = false;
    let closed = false;
    let disconnected = false;
    const stop = () => {
      if (cancelled || closed) return;
      cancelled = true;
      if (!proc.pid) return;
      if (process.platform === "win32") {
        const killer = spawn("taskkill", ["/pid", String(proc.pid), "/T", "/F"], {
          windowsHide: true,
          stdio: "ignore",
        });
        killer.on("error", () => proc.kill());
      } else {
        try {
          process.kill(-proc.pid, "SIGTERM");
        } catch {
          proc.kill();
        }
        const timer = setTimeout(() => {
          if (!closed && proc.pid)
            try {
              process.kill(-proc.pid, "SIGKILL");
            } catch {
              proc.kill("SIGKILL");
            }
        }, 1500);
        timer.unref?.();
      }
    };
    const key = id ?? crypto.randomUUID();
    commands.set(key, { cwd: targetCwd, stop });
    const signal = c.req.raw.signal;
    const abort = () => {
      disconnected = true;
      stop();
    };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    const stream = new ReadableStream({
      cancel: abort,
      start(controller) {
        const write = (chunk: Buffer | string) => {
          if (closed || disconnected) return;
          if (!capture) return controller.enqueue(chunk);
          const data = chunk.toString();
          capture.write(data);
          controller.enqueue(Buffer.from(JSON.stringify({ data }) + "\n"));
        };
        const finish = (message: string, code: number | null, error?: string) => {
          if (closed) return;
          const trailer = "\r\n\x1b[90m[" + message + "]\x1b[0m\r\n";
          if (capture && !disconnected) {
            const result = capture.finish(code, error);
            controller.enqueue(Buffer.from(JSON.stringify({ data: trailer, result }) + "\n"));
          } else write(Buffer.from(trailer));
          closed = true;
          commands.delete(key);
          signal.removeEventListener("abort", abort);
          if (!disconnected) controller.close();
        };
        if (capture) {
          proc.stdout.setEncoding("utf8");
          proc.stderr.setEncoding("utf8");
        }
        proc.stdout.on("data", write);
        proc.stderr.on("data", write);
        proc.once("close", (code, sig) =>
          finish(cancelled ? "已取消" : "Process finished with exit code " + (code ?? sig),
            code, cancelled ? "已取消" : sig ?? undefined),
        );
        proc.once("error", (err) => finish("Process error: " + err.message, null, err.message));
      },
    });

    return new Response(stream, {
      headers: {
        "Content-Type": capture ? "application/x-ndjson" : "application/octet-stream",
        "Cache-Control": "no-cache",
      },
    });
  } catch (err: unknown) {
    console.error(`[Universal] terminal exec failed: ${errorMessage(err)}`);
    return json({ ok: false, error: errorMessage(err) }, 500);
  }
});
