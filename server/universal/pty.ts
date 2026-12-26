/**
 * 真 PTY 会话层（node-pty）：给终端抽屉提供可交互 shell。
 *
 * 为什么独立一层：
 * - node-pty 是 native 模块，Bun 下不可用 → isPtyAvailable() 守卫，
 *   Bun 网关（dev）走 501 + 前端回落 one-shot；Node 网关（dev:server:node
 *   / Electron 主进程）全功能。
 * - Windows 已知坑（社区 issue #827 一类）在此统一处理：
 *   ① env 全量继承（丢 SystemRoot 会导致 PowerShell 报 8009001d）；
 *   ② resize-after-exit 必须吞掉（ConPTY 句柄已死时 resize 会同步抛错，
 *   未捕获即崩整个网关进程）。
 *
 * 传输：WebSocket（见 attachPtyUpgrade），1 连接 = 1 pty；WS 断后会话进
 * 3 分钟保留期（见 PTY_GRACE_MS），同 id 重连即续接原 shell（刷新/闪断
 * 不丢状态），到期无续接才杀。resize 走 HTTP POST（避免 WS 文本帧与控制帧的歧义）。
 */
import { prepareShellIntegration, type ShellIntegration } from "./shell-integration";
import type { ShellStatus } from "../../shared/terminal-context";
import { createRequire } from "node:module";
import * as fs from "node:fs";
import * as path from "node:path";
import type * as http from "node:http";
import type { Socket } from "node:net";
import type { WebSocket } from "ws";
import { gatewayAuthHeaders } from "./security";
import { parseWslCwd, ptySpawnForCwd } from "./wsl";
import { resolveInteractiveShell } from "./platform/shell";
import { applyAdaptiveBuildEnv, wrapCommandForLinuxScope } from "./resource-limits";
import { errorMessage } from "./errors";

export const PTY_PATH = "/api/universal/terminal/pty";
export const PTY_MIN_COLS = 20;
export const PTY_MAX_COLS = 300;
export const PTY_MIN_ROWS = 5;
export const PTY_MAX_ROWS = 100;

export interface PtySize {
  cols: number;
  rows: number;
}

export interface PtySession {
  id: string;
  cwd: string;
  pid?: number;
  shell?: string;
  integration?: ShellIntegration;
  exited: boolean;
  exitCode: number | null;
  kill: () => void;
  write: (data: string) => void;
  resize: (cols: number, rows: number) => void;
  onData: (cb: (data: string) => void) => void;
  onExit: (cb: (code: number) => void) => void;
  initialOutput?: () => string;
}

export type PtySpawner = (shell: string, args: string[], opts: Record<string, unknown>) => {
  onData: (cb: (data: string) => void) => void;
  onExit: (cb: (e: { exitCode: number; signal?: number }) => void) => void;
  write: (data: string) => void;
  resize: (cols: number, rows: number) => void;
  kill: (signal?: string) => void;
  readonly process: string;
  readonly pid?: number;
};

/** 按平台选 shell（纯函数，可测）：优先用户本机 pwsh（PowerShell 7+），再回落。 */
export function shellForPlatform(platform: string): { shell: string; args: string[] } {
  const resolved = resolveInteractiveShell({ platform: platform as NodeJS.Platform });
  return { shell: resolved.shell, args: resolved.args };
}

/** 钳制终端尺寸（纯函数，可测）。 */
export function clampPtySize(cols: number, rows: number): PtySize {
  const c = Math.floor(Number(cols));
  const r = Math.floor(Number(rows));
  return {
    cols: Math.min(Math.max(Number.isFinite(c) ? c : 80, PTY_MIN_COLS), PTY_MAX_COLS),
    rows: Math.min(Math.max(Number.isFinite(r) ? r : 24, PTY_MIN_ROWS), PTY_MAX_ROWS),
  };
}

/** cwd 守卫（与 exec 端点同级：存在 + 是目录；真 shell 做不了命令 allowlist，见文件头）。 */
export function resolvePtyCwd(raw: string): { ok: true; cwd: string } | { ok: false; error: string } {
  const cwd = String(raw || "").trim();
  if (!cwd) return { ok: false, error: "cwd is required" };
  // Windows 网关下直接填 Linux 路径（/home/...）必然不存在：指一条明路，不静默 400。
  if (process.platform === "win32" && !parseWslCwd(cwd) && cwd.startsWith("/")) {
    return { ok: false, error: `Windows 网关不认 Linux 路径 ${cwd}：WSL 目录请用 \\\\wsl$\\<distro>\\... 形式` };
  }
  try {
    const resolved = path.resolve(cwd);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      return { ok: false, error: "cwd 不存在或不是有效目录" };
    }
    return { ok: true, cwd: resolved };
  } catch (err: unknown) {
    return { ok: false, error: errorMessage(err) || "cwd 校验失败" };
  }
}

const sessions = new Map<string, PtySession>();

/** 断线保留期：WS 断后 shell 再活这么久，等同 id 续接（刷新/闪断不丢状态）。 */
export const PTY_GRACE_MS = 3 * 60 * 1000;

const graceTimers = new Map<string, ReturnType<typeof setTimeout>>();
/** 有活 WS 挂着的会话 id → WS（重影接管时关旧端；stale close 凭此免误杀）。 */
const attachedWs = new Map<string, WebSocket>();

function clearGraceTimer(id: string): void {
  const t = graceTimers.get(id);
  if (t !== undefined) {
    clearTimeout(t);
    graceTimers.delete(id);
  }
}

/** 诊断/单测用：当前在断线保留期内的会话 id。 */
export function ptyGraceIds(): string[] {
  return [...graceTimers.keys()];
}

function defaultSpawner(): PtySpawner | null {
  const impl = loadPtyImpl();
  if (!impl) return null;
  return (shell, args, opts) => impl.spawn(shell, args, opts as never) as never;
}

let ptyImpl: { spawn: PtySpawner } | null | undefined;
let ptyLoadError = "";
/** 最近一次加载失败原因（status 路由诚实透出，不编造）。 */
export function ptyUnavailableReason(): string {
  if ((process.versions as Record<string, string | undefined>)?.bun) {
    return "Bun 网关无 native node-pty，请切 dev:server:node 或用 Electron 内置网关";
  }
  return ptyLoadError || "node-pty 加载失败（原因未知）";
}
function loadPtyImpl(): { spawn: PtySpawner } | null {
  if (ptyImpl !== undefined) return ptyImpl;
  // Bun 无 native node-pty：直接不可用，不抛错（调用方回 501）。
  if ((process.versions as Record<string, string | undefined>)?.bun) {
    ptyImpl = null;
    return ptyImpl;
  }
  const attempts: Array<() => unknown> = [];
  try {
    // 双运行时解析：Electron main 是 Bun 打出的 CJS 包，裸 require 可用
    // （external 原样保留，相对 main.cjs 定位），优先走它；Node ESM
    //（server/node.ts、vitest）无 require，走 createRequire。
    // 注意：Bun 打包会把下行 import.meta.url 内联成编译期绝对路径，但该
    // 分支在包内永不可达（cjsRequire 恒真），仅 Node ESM 下是活代码。
    // 另注意：此处不可用 `module.require`——Bun 会把它改写成不存在的
    // `module_pty` 导致包内加载失败（已踩坑）。
    const cjsRequire =
      typeof require !== "undefined" ? (require as (id: string) => unknown) : undefined;
    const req = cjsRequire ?? createRequire(import.meta.url);
    attempts.push(() => req("node-pty"));
    // 正式包：native 在 app.asar.unpacked，asar 内代码的 require 解析
    // 不到它，必须按绝对路径直引（process.resourcesPath 只在 Electron 有）。
    const resourcesPath = (process as unknown as { resourcesPath?: string }).resourcesPath;
    if (resourcesPath) {
      const unpacked = path.join(resourcesPath, "app.asar.unpacked", "node_modules", "node-pty");
      attempts.push(() => req(unpacked));
    }
  } catch (err) {
    ptyLoadError = (err as Error).message;
    console.warn(`[PTY] node-pty 不可用（回落 one-shot）：${ptyLoadError}`);
    ptyImpl = null;
    return ptyImpl;
  }
  for (const run of attempts) {
    try {
      ptyImpl = run() as { spawn: PtySpawner };
      return ptyImpl;
    } catch (err) {
      ptyLoadError = (err as Error).message;
    }
  }
  console.warn(`[PTY] node-pty 不可用（回落 one-shot）：${ptyLoadError}`);
  ptyImpl = null;
  return ptyImpl;
}

/** node-pty 是否可用（Bun/缺 prebuild 时 false，前端据此回落）。 */
export function isPtyAvailable(): boolean {
  return loadPtyImpl() !== null;
}

/**
 * 建会话（spawner 可注入，单测用假 pty；生产走 defaultSpawner）。
 * resize 包了 exited 守卫 + try/catch：ConPTY 死后 resize 同步抛错，
 * 不吞即崩网关（社区 #827 同类問題）。
 */
export function createPtySession(
  id: string,
  cwd: string,
  size: PtySize,
  spawnFn?: PtySpawner | null,
  launch?: { command: string; args: string[]; env: NodeJS.ProcessEnv },
  integrate = false,
): PtySession {
  const spawn = spawnFn ?? defaultSpawner();
  if (!spawn) throw new Error("pty-unavailable");
  // WSL 工作区（\\wsl$\...）：子进程 cwd 不能是 UNC，改走 wsl.exe --cd（见 wsl.ts）。
  const plan = launch ? { shell: launch.command, args: launch.args, spawnCwd: cwd } : ptySpawnForCwd(process.platform, cwd, process.cwd());
  const size0 = clampPtySize(size.cols, size.rows);
  const hooks = integrate && !launch && !id.startsWith("acp-auth-") ? prepareShellIntegration(plan.shell) : undefined;
  const rawArgs = hooks?.args ?? plan.args;
  const scoped = spawnFn
    ? { command: plan.shell, args: rawArgs, isolated: false }
    : wrapCommandForLinuxScope(plan.shell, rawArgs, {
        label: `AutumnFlow PTY (${path.basename(plan.shell)})`,
      });
  const start = () => spawn(scoped.command, scoped.args, {
    // Use the OS ConPTY implementation; release packages omit node-pty's
    // opt-in experimental conpty.dll/OpenConsole.exe pair.
    useConptyDll: false,
    name: "xterm-256color",
    cwd: plan.spawnCwd,
    cols: size0.cols,
    rows: size0.rows,
    // 全量继承：Windows 丢 SystemRoot 会导致 PowerShell 启动失败（8009001d）。
    env: applyAdaptiveBuildEnv({ ...process.env, TERM: "xterm-256color", ...launch?.env, ...hooks?.env }),
  });
  let child: ReturnType<PtySpawner>;
  try {
    child = start();
    if (hooks) child.onExit(hooks.dispose);
  } catch (err) {
    hooks?.dispose();
    throw err;
  }
  const session: PtySession = {
    id,
    cwd,
    pid: child.pid,
    shell: path.basename(plan.shell),
    integration: hooks?.integration,
    exited: false,
    exitCode: null,
    kill: () => {
      try {
        child.kill();
      } catch {
        // 已死：忽略
      }
    },
    write: (data) => {
      if (session.exited) return;
      try {
        child.write(data);
      } catch {
        // 写死管道：忽略，等 onExit 收尸
      }
    },
    resize: (cols, rows) => {
      if (session.exited) return;
      const s = clampPtySize(cols, rows);
      try {
        child.resize(s.cols, s.rows);
      } catch {
        // resize-after-exit 竞态：吞掉（句柄已死，调也没意义）
      }
    },
    onData: (cb) => child.onData(cb),
    onExit: (cb) =>
      child.onExit((e) => {
        session.exited = true;
        session.exitCode = e.exitCode;
        cb(e.exitCode);
      }),
  };
  sessions.set(id, session);
  return session;
}

export function getPtySession(id: string): PtySession | undefined {
  return sessions.get(id);
}

// The launch directory stays immutable for reconnects. Never interpret PTY
// text (including OSC escape sequences) as authority to switch repositories.
export async function shellDirectory(session: PtySession): Promise<string | null> {
  if (process.platform !== "linux" || !session.pid || session.exited) return null;
  const cwd = await fs.promises.readlink(`/proc/${session.pid}/cwd`).catch(() => null);
  return cwd && path.isAbsolute(cwd) && !session.exited && sessions.get(session.id) === session ? cwd : null;
}

export async function activePtyDirectories() {
  const live = [...sessions.values()].filter((session) => !session.exited);
  const current = await Promise.all(live.map(shellDirectory));
  return [...live.map((session) => session.cwd), ...current.filter((dir): dir is string => !!dir)];
}

/** Read-only inventory for the quit/update guard. */
export function listPtySessions(): Array<{
  id: string;
  cwd: string;
  exited: boolean;
  exitCode: number | null;
  attached: boolean;
  grace: boolean;
}> {
  return [...sessions.values()].map((session) => ({
    id: session.id,
    cwd: session.cwd,
    exited: session.exited,
    exitCode: session.exitCode,
    attached: attachedWs.has(session.id),
    grace: graceTimers.has(session.id),
  }));
}

export async function endPtySession(id: string): Promise<boolean> {
  const session = sessions.get(id);
  if (!session || session.exited) return true;
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), 3000);
    session.onExit(() => {
      clearTimeout(timer);
      if (sessions.get(id) === session) {
        clearGraceTimer(id);
        sessions.delete(id);
        attachedWs.delete(id);
      }
      resolve(true);
    });
    session.kill();
  });
}

export function destroyPtySession(id: string): void {
  clearGraceTimer(id);
  attachedWs.delete(id);
  const s = sessions.get(id);
  if (!s) return;
  sessions.delete(id);
  s.kill();
}

/**
 * WS 断开：会话不立即杀，进保留期（到期无续接才杀，见 grace timer）。
 * 已退出/未知会话 → false（调用方无事可做）。
 */
export function detachPtySession(id: string): boolean {
  const s = sessions.get(id);
  if (!s || s.exited) return false;
  attachedWs.delete(id);
  clearGraceTimer(id);
  graceTimers.set(id, setTimeout(() => destroyPtySession(id), PTY_GRACE_MS));
  return true;
}

/**
 * 同 id 续接：保留期内且未退出的会话交还给新 WS，不 spawn 新 shell。
 * 不存在/已退出 → undefined（调用方走新建；destroy 残留后 create）。
 */
export function tryResumePtySession(id: string): PtySession | undefined {
  const s = sessions.get(id);
  if (!s || s.exited) return undefined;
  clearGraceTimer(id);
  return s;
}

/** 新 WS 接管会话：旧活 WS（重影）先关，防双端同时读写。 */
export function attachPtySocket(id: string, ws: WebSocket): void {
  const old = attachedWs.get(id);
  if (old && old !== ws) {
    try {
      old.close(1000, "superseded");
    } catch {
      // 关闭中：忽略
    }
  }
  attachedWs.set(id, ws);
}

/** 进程退出兜底：子 shell 不随网关陪葬（Windows 尤其会 lingering）。 */
try {
  process.on("exit", () => {
    for (const [, s] of sessions) {
      try {
        s.kill();
      } catch {
        // 退出路径：忽略
      }
    }
  });
} catch {
  // 非 Node 运行时（Bun 无此需求）：忽略
}

const wiredSessions = new WeakSet<PtySession>();

interface UpgradeHead {
  headers: Record<string, string | string[] | undefined>;
  url?: string;
}

/**
 * 会话 ↔ WS 接线（新建与续接共用）：shell 输出→WS，WS 输入→shell 全量透传。
 * WS 断开只 detach（进保留期），到期无续接才杀 shell；stale close（接管后
 * 旧端的 close）因 attachedWs 已换新，不会误杀。
 */
// Keep only output that had no attached reader. Auth terminals already own their
// initialOutput replay and must never share this buffer.
const pendingOutput = new WeakMap<PtySession, { text: string; truncated: boolean }>();
const MAX_PENDING_CHARS = 64 * 1024;

// The sharing grant belongs to a connected socket. Detaching, superseding,
// closing or replacing it removes access, even during the reconnect grace period.
const sharedSockets = new WeakMap<WebSocket, { conversationId: number; title: string; resultId?: string }>();
const owners = new WeakMap<PtySession, number>();

function setSharing(session: PtySession, ws: WebSocket, data: Buffer) {
  sharedSockets.delete(ws);
  if (data.length > 1024) return;
  try {
    const { conversationId, title, resultId } = JSON.parse(data.toString());
    if (!Number.isSafeInteger(conversationId) || conversationId < 1 || typeof title !== "string") return;
    if (owners.has(session) && owners.get(session) !== conversationId) return;
    owners.set(session, conversationId);
    const approved = typeof resultId === "string" && resultId === session.integration?.last?.id;
    sharedSockets.set(ws, { conversationId, title: title.slice(0, 64), resultId: approved ? resultId : undefined });
  } catch { /* malformed control frames are never shell input */ }
}

async function shellStatus(session: PtySession): Promise<ShellStatus> {
  const status: ShellStatus = { shell: session.shell ?? "", cwd: null, foreground: "unknown" };
  if (session.integration?.ready) {
    status.commandRunning = session.integration.running;
    if (session.integration.last) {
      const { completedAt, exitCode, durationMs, truncated } = session.integration.last;
      status.lastResult = { completedAt, exitCode, durationMs, truncated };
    }
  }
  if (process.platform !== "linux" || !session.pid || session.exited) return status;
  const proc = "/proc/" + session.pid;
  const [cwd, stat, flags] = await Promise.all([
    shellDirectory(session),
    fs.promises.readFile(proc + "/stat", "utf8").catch(() => ""),
    fs.promises.readFile(proc + "/status", "utf8").catch(() => ""),
  ]);
  // /proc stat fields 5 (process group) and 8 (TTY foreground process group).
  // The parenthesized comm field can contain spaces and parentheses.
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  if (Number(fields[2]) > 0 && Number(fields[5]) > 0)
    status.foreground = fields[2] === fields[5] ? "shell" : "job";
  status.cwd = cwd;
  if (/^NoNewPrivs:\s+1$/m.test(flags)) status.noNewPrivs = true;
  return status;
}

export async function sharedTerminalStatuses(conversationId: number) {
  const results = await Promise.all([...attachedWs].map(async ([id, ws]) => {
    const grant = sharedSockets.get(ws);
    const session = sessions.get(id);
    if (!session || grant?.conversationId !== conversationId || id.startsWith("acp-auth-")) return null;
    const status = await shellStatus(session);
    if (session.exited || sessions.get(id) !== session || attachedWs.get(id) !== ws
      || ws.readyState !== ws.OPEN || sharedSockets.get(ws) !== grant) return null;
    const resultId = grant.resultId === session.integration?.last?.id ? grant.resultId : undefined;
    return { title: grant.title, launchCwd: session.cwd, ...status, resultId };
  }));
  return results.filter((s) => s !== null);
}

// Recheck the exact immutable result on every read. No history, fallback to
// "latest", or global PTY ID lookup is available to the agent.
export function sharedTerminalResult(conversationId: number, resultId: string) {
  for (const [id, ws] of attachedWs) {
    const grant = sharedSockets.get(ws);
    if (grant?.conversationId !== conversationId || grant.resultId !== resultId || ws.readyState !== ws.OPEN) continue;
    const session = sessions.get(id);
    const result = session?.integration?.last;
    if (!session?.exited && result?.id === resultId) return result;
  }
  return null;
}

// Opt-in binary frames carry the live shell directory. Text frames remain
// exclusively terminal output. Check on attach and at most once per burst.
const scheduleDirectory = new WeakMap<WebSocket, () => void>();
function trackDirectory(session: PtySession, ws: WebSocket, withStatus: boolean) {
  let last: string | null = null;
  let lastResultId: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const update = async () => {
    timer = undefined;
    const status = withStatus ? await shellStatus(session) : null;
    const frame = status ? JSON.stringify({ type: "shell-status", ...status }) : await shellDirectory(session);
    if (attachedWs.get(session.id) !== ws || ws.readyState !== ws.OPEN) return;
    if (frame !== last) {
      ws.send(Buffer.from(frame ?? ""));
      last = frame;
    }
    const result = withStatus && session.integration?.last;
    if (result && result.id !== lastResultId) {
      ws.send(Buffer.from(JSON.stringify({ type: "terminal-result", result })));
      lastResultId = result.id;
    }
    // Silent foreground jobs may finish without printing a prompt.
    if (status?.foreground === "job") timer ??= setTimeout(update, 1000);
  };
  scheduleDirectory.set(ws, () => {
    timer ??= setTimeout(update, 180);
  });
  ws.once("close", () => clearTimeout(timer));
  timer = setTimeout(update, 0);
}

function wirePtySocket(id: string, session: PtySession, ws: WebSocket, tracking: string | null): void {
  const withStatus = tracking === "status" && !id.startsWith("acp-auth-");
  if (withStatus || (tracking === "1" && process.platform === "linux" && !id.startsWith("acp-auth-")))
    trackDirectory(session, ws, withStatus);
  const initial = session.initialOutput?.();
  if (initial && ws.readyState === ws.OPEN) ws.send(initial);
  const pending = pendingOutput.get(session);
  if (pending && ws.readyState === ws.OPEN) {
    if (pending.truncated) ws.send("\r\n[断线期间输出过长，仅保留末尾内容]\r\n");
    ws.send(pending.text);
    pendingOutput.delete(session);
  }
  if (!wiredSessions.has(session)) {
    wiredSessions.add(session);
    // One pair of listeners per shell. Reconnects only change the owner.
    session.onData((data) => {
      if (sessions.get(id) !== session) return;
      const socket = attachedWs.get(id);
      const text = session.integration?.consume(data) ?? data;
      if (socket && socket.readyState === socket.OPEN) {
        if (text) socket.send(text);
        scheduleDirectory.get(socket)?.();
      } else if (!id.startsWith("acp-auth-")) {
        const previous = pendingOutput.get(session);
        const combined = (previous?.text ?? "") + text;
        pendingOutput.set(session, {
          text: combined.slice(-MAX_PENDING_CHARS),
          truncated: !!previous?.truncated || combined.length > MAX_PENDING_CHARS,
        });
      }
    });
    session.onExit((code) => {
      if (sessions.get(id) !== session) return;
      clearGraceTimer(id);
      const socket = attachedWs.get(id);
      sessions.delete(id);
      attachedWs.delete(id);
      if (!socket) return;
      try {
        if (socket.readyState === socket.OPEN) socket.send("\r\n\x1b[90m[shell exited " + code + "]\x1b[0m\r\n");
      } catch {
        // The browser may already have disconnected.
      }
      socket.close(1000, "exited-" + code);
    });
  }
  // 客户端 → pty：全量透传（shell 自己回显；Ctrl+C 即 \x03 即 SIGINT）。
  ws.on("message", (msg: Buffer, binary: boolean) => {
    if (attachedWs.get(id) !== ws) return;
    if (withStatus && binary) return setSharing(session, ws, msg);
    session.write(msg.toString());
    if (withStatus && (msg.includes(13) || msg.includes(10) || msg.includes(3))) scheduleDirectory.get(ws)?.();
  });
  const onGone = () => {
    if (attachedWs.get(id) === ws) detachPtySession(id);
  };
  ws.on("close", onGone);
  ws.on("error", onGone);
}

/**
 * 把 WS 升级挂到 Node http.Server（server/node.ts 与 Electron main.ts 调；
 * Bun.serve 的 server/index.ts 不调——Bun 下无 pty，status 路由回 501）。
 * 鉴权复用 gatewayAuthHeaders（token 必填 + loopback/Origin 规则与 HTTP 一致；
 * WS 浏览器发不了自定义头，token 走 `?token=` 查询参数）。
 */
export async function attachPtyUpgrade(server: http.Server): Promise<void> {
  const { WebSocketServer } = await import("ws");
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req: UpgradeHead & { headers: Record<string, string | undefined> }, socket: Socket, head: Buffer) => {
    let url: URL;
    try {
      url = new URL(req.url || "", `http://${req.headers.host || "127.0.0.1"}`);
    } catch {
      socket.destroy();
      return;
    }
    if (url.pathname !== PTY_PATH) return; // 非 PTY 升级：不归我们管
    // 浏览器 WebSocket 发不了 Authorization 头：额外接受 `?token=`（仅此升级路径）。
    const check = gatewayAuthHeaders(
      new Request(url.toString(), {
        headers: {
          ...(req.headers.host ? { host: req.headers.host } : {}),
          ...(req.headers.origin ? { origin: req.headers.origin as string } : {}),
          ...(req.headers.authorization ? { authorization: req.headers.authorization as string } : {}),
          ...(req.headers.cookie ? { cookie: req.headers.cookie as string } : {}),
        },
      }),
      { allowQueryToken: true }
    );
    if (!check.ok) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    if (!isPtyAvailable()) {
      socket.write("HTTP/1.1 501 Not Implemented\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const cwdCheck = resolvePtyCwd(url.searchParams.get("cwd") || "");
    if (!cwdCheck.ok) {
      socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const ptyId = (url.searchParams.get("ptyId") || "").slice(0, 64) || `pty-${Date.now()}`;
    const trackCwd = url.searchParams.get("trackCwd");
    const size = clampPtySize(
      parseInt(url.searchParams.get("cols") || "80", 10),
      parseInt(url.searchParams.get("rows") || "24", 10)
    );
    wss.handleUpgrade(req as never, socket, head, (ws) => {
      // 续接优先：保留期内的同 id 会话直接交还新 WS（不 spawn 新 shell）。
      const existing = getPtySession(ptyId);
      if (existing && !ptyId.startsWith("acp-auth-") && path.resolve(existing.cwd) !== cwdCheck.cwd) {
        ws.close(1008, "workspace mismatch");
        return;
      }
      const resumed = tryResumePtySession(ptyId);
      if (resumed) {
        attachPtySocket(ptyId, ws);
        wirePtySocket(ptyId, resumed, ws, trackCwd);
        try {
          if (ws.readyState === ws.OPEN) ws.send(`\r\n\x1b[90m[已续接会话]\x1b[0m\r\n`);
        } catch {
          // 关闭中：忽略
        }
        return;
      }
      // Auth terminals are prepared by the server; never replace an exited or
      // cancelled login process with an unrelated interactive shell.
      if (ptyId.startsWith("acp-auth-")) {
        const previous = getPtySession(ptyId);
        const initial = previous?.initialOutput?.();
        if (initial) ws.send(initial);
        ws.close(1000, `exited-${previous?.exitCode ?? "unknown"}`);
        return;
      }
      let session: PtySession;
      try {
        // 无可续接（未知/已退出/保留期外）：清残留后建新会话。
        destroyPtySession(ptyId);
        session = createPtySession(ptyId, cwdCheck.cwd, size, undefined, undefined, trackCwd === "status");
      } catch (err) {
        ws.close(1011, (err as Error).message || "pty spawn failed");
        return;
      }
      attachPtySocket(ptyId, ws);
      wirePtySocket(ptyId, session, ws, trackCwd);
    });
  });
}
