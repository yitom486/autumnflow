/**
 * Session-scoped Host Filesystem, Terminal & Transport Decorator for `AcpClientEngine`.
 *
 * Combines:
 * 1. `@yitom/acp-client/internal`'s `acpReadTextFile` (bounded 2 MiB chunked read +
 *    `realpath` symlink anti-escape) for reads inside workspace roots, plus a
 *    byte-bounded streaming reader (`ACP_FS_MAX_READ_BYTES`) for external docs/toolchains
 *    so agents can never OOM the host on giant files.
 * 2. Strict workspace-confined writes (`isPathAllowed` + `realPathLoose`) rejecting
 *    out-of-root writes loudly with `acp.RequestError(-32602, ...)`.
 * 3. Session-scoped `AcpTerminalManager` ownership checks & released-output cache.
 * 4. `AsyncLocalStorage`-backed per-session `cwd` injection so a single long-lived
 *    `AcpClientEngine` process cleanly serves conversations across multiple workspaces
 *    (including `AcpMcpSessionRecovery` session restores!).
 */
import { AsyncLocalStorage } from "node:async_hooks";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import * as acp from "@agentclientprotocol/sdk";
import {
  ACP_FS_MAX_READ_BYTES,
  acpReadTextFile,
  AcpTerminalManager,
  closeAcpSessions,
  connectSdkClient,
  createSdkRequestActivityController,
  registerAcpClientHandlers,
  sdkRequest,
  sdkRequestWithActivity,
  type AcpTerminalOutputSnapshot,
  type AgentTransportPort,
} from "@yitom/acp-client/internal";
import {
  dangerousRootReason,
  getWorkspaceRoots,
  isPathAllowed,
  realPathLoose,
} from "../universal/security";
import {
  resolveAdaptiveCargoBuildJobs,
  wrapCommandForLinuxScope,
} from "../universal/resource-limits";

export const sessionCwdStorage = new AsyncLocalStorage<string>();

export type HostActivityEmitter = (sessionId: string, kind: string, detail?: unknown) => void;

export type HostTerminalEvent =
  | {
      type: "started";
      sessionId: string;
      terminalId: string;
      command: string;
      args: string[];
      cwd: string;
      startedAt: number;
    }
  | {
      type: "exited";
      sessionId: string;
      terminalId: string;
      exitCode: number | null;
      signal: string | null;
      output: string;
      killedByUser: boolean;
      completedAt: number;
    };

export type HostTerminalEventEmitter = (event: HostTerminalEvent) => void;

const UNIX_BLOCKED_READ_WRITE = ["/etc", "/proc", "/sys"];
const WIN_BLOCKED_READ_WRITE = ["c:\\windows", "c:\\program files", "c:\\program files (x86)"];

async function readBoundedTextFile(
  filePath: string,
  line?: number,
  limit?: number,
  maxReadBytes = ACP_FS_MAX_READ_BYTES,
): Promise<{ content: string }> {
  const handle = await fsp.open(filePath, "r");
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new Error(`Not a regular file: ${filePath}`);
    }
    const startLine = Math.max(1, line ?? 1);
    const maxLines = limit != null && limit >= 0 ? limit : Number.POSITIVE_INFINITY;
    const chunkSize = 64 * 1024;
    const buf = Buffer.allocUnsafe(chunkSize);
    let position = 0;
    let totalRead = 0;
    let currentLine = 1;
    let carry = "";
    const outLines: string[] = [];
    let truncated = false;

    const pushLine = (text: string) => {
      if (currentLine >= startLine && outLines.length < maxLines) {
        outLines.push(text);
      }
      currentLine += 1;
    };

    while (outLines.length < maxLines) {
      const remainingBudget = maxReadBytes - totalRead;
      if (remainingBudget <= 0) {
        truncated = true;
        break;
      }
      const toRead = Math.min(chunkSize, remainingBudget);
      const { bytesRead } = await handle.read(buf, 0, toRead, position);
      if (bytesRead === 0) break;
      position += bytesRead;
      totalRead += bytesRead;
      carry += buf.subarray(0, bytesRead).toString("utf8");

      let idx = carry.indexOf("\n");
      while (idx !== -1) {
        pushLine(carry.slice(0, idx));
        carry = carry.slice(idx + 1);
        if (outLines.length >= maxLines) break;
        idx = carry.indexOf("\n");
      }
    }

    if (outLines.length < maxLines && carry.length > 0) {
      pushLine(carry);
    }

    const content = outLines.join("\n");
    return {
      content: truncated
        ? `${content}\n[truncated after ${maxReadBytes} bytes by AutumnFlow host fs guard]`
        : content,
    };
  } finally {
    await handle.close();
  }
}

export class StudioHostGuard {
  private readonly agentId: string;
  private readonly emitActivity: HostActivityEmitter;
  private readonly emitTerminalEvent?: HostTerminalEventEmitter;
  private readonly sessionRoots = new Map<string, string[]>();
  readonly terminals = new AcpTerminalManager();
  private readonly terminalOwners = new Map<string, string>();
  private readonly killedByUserTerminals = new Set<string>();
  private readonly exitedTerminals = new Set<string>();
  private readonly releasedTerminals = new Map<
    string,
    { sessionId: string; output: AcpTerminalOutputSnapshot }
  >();

  constructor(
    agentId: string,
    emitActivity: HostActivityEmitter,
    emitTerminalEvent?: HostTerminalEventEmitter,
  ) {
    this.agentId = agentId;
    this.emitActivity = emitActivity;
    this.emitTerminalEvent = emitTerminalEvent;
  }

  /** Validate and normalize session roots (`cwd` + `additionalDirectories`). */
  sessionRootsFor(cwd: string, additionalDirectories?: readonly string[]): string[] {
    const dirs = [cwd, ...(additionalDirectories ?? [])].filter(Boolean);
    const roots: string[] = [];
    for (const dir of dirs) {
      const bad = dangerousRootReason(dir);
      if (bad) throw new Error(`session workspace rejected: ${bad}`);
      const abs =
        process.platform === "win32" && (dir.startsWith("/home/") || dir.startsWith("/root/"))
          ? dir.replace(/\\/g, "/")
          : path.resolve(dir);
      if (!roots.includes(abs)) roots.push(abs);
    }
    return roots;
  }

  rememberSessionRoots(sessionId: string, roots: string[]): void {
    if (!sessionId || roots.length === 0) return;
    this.sessionRoots.set(sessionId, [...roots]);
  }

  forgetSession(sessionId: string): void {
    this.sessionRoots.delete(sessionId);
    this.terminals.releaseSession(sessionId);
    for (const [tid, owner] of this.terminalOwners) {
      if (owner === sessionId) {
        this.terminalOwners.delete(tid);
        this.killedByUserTerminals.delete(tid);
      }
    }
    for (const [tid, entry] of this.releasedTerminals) {
      if (entry.sessionId === sessionId) this.releasedTerminals.delete(tid);
    }
  }

  releaseAll(): void {
    this.terminals.releaseAll();
    this.terminalOwners.clear();
    this.killedByUserTerminals.clear();
    this.exitedTerminals.clear();
    this.releasedTerminals.clear();
  }

  getSessionCwd(sessionId: string): string | undefined {
    return this.sessionRoots.get(sessionId)?.[0];
  }

  allowedRootsFor(sessionId: string): string[] {
    return [...(this.sessionRoots.get(sessionId) ?? []), ...getWorkspaceRoots()];
  }

  checkFsPath(raw: string, sessionId: string, op: string, mode: "read" | "write"): string {
    if (!raw || !raw.trim()) throw new acp.RequestError(-32602, `fs/${op} failed: path is required`);
    let resolved: string;
    try {
      resolved = path.resolve(raw);
    } catch {
      throw new acp.RequestError(-32602, `fs/${op} failed: invalid path`);
    }

    // Resolve symlinks loosely before enforcing system-directory blocks.
    let canonical = resolved;
    try {
      canonical = realPathLoose(resolved);
    } catch {
      canonical = resolved;
    }

    const cmp = process.platform === "win32" ? canonical.toLowerCase() : canonical;
    const blocked = process.platform === "win32" ? WIN_BLOCKED_READ_WRITE : UNIX_BLOCKED_READ_WRITE;
    for (const prefix of blocked) {
      if (cmp === prefix || cmp.startsWith(prefix + path.sep)) {
        this.emitActivity(sessionId, `fs_${op}_blocked`, { path: raw, resolved: canonical });
        throw new acp.RequestError(
          -32602,
          `fs/${op} denied: system path not accessible (${canonical})`,
        );
      }
    }

    if (mode === "write") {
      const roots = this.sessionRoots.get(sessionId) ?? [];
      if (!isPathAllowed(resolved, roots)) {
        const allowed = this.allowedRootsFor(sessionId);
        this.emitActivity(sessionId, `fs_${op}_blocked`, {
          path: raw,
          resolved: canonical,
          allowedRoots: allowed,
        });
        console.warn(`[Runtime:${this.agentId}] fs/${op} denied outside workspace: ${canonical}`);
        throw new acp.RequestError(
          -32602,
          `fs/${op} denied: ${canonical} is outside allowed workspace roots (${allowed.join(", ") || "none"}).`,
          { path: raw, resolved: canonical, allowedRoots: allowed },
        );
      }
    }

    return resolved;
  }

  async readTextFile(
    params: acp.ReadTextFileRequest,
    maxReadBytes = ACP_FS_MAX_READ_BYTES,
  ): Promise<acp.ReadTextFileResponse> {
    const sid = params.sessionId || "";
    this.emitActivity(sid, "fs_read", { path: params.path, line: params.line, limit: params.limit });
    const resolved = this.checkFsPath(params.path, sid, "read_text_file", "read");

    const sessionCwd = this.getSessionCwd(sid);
    try {
      // Inside session workspace: delegate directly to acp-client's hardened acpReadTextFile
      // (strict realpath containment + chunked bounded read).
      if (sessionCwd && isPathAllowed(resolved, [sessionCwd])) {
        return await acpReadTextFile({
          path: resolved,
          workspaceRoot: sessionCwd,
          line: params.line ?? undefined,
          limit: params.limit ?? undefined,
          maxReadBytes,
        });
      }
      // Outside workspace (docs, installed toolchains): enforce system-path block + byte budget.
      return await readBoundedTextFile(
        resolved,
        params.line ?? undefined,
        params.limit ?? undefined,
        maxReadBytes,
      );
    } catch (err) {
      if (err instanceof acp.RequestError) throw err;
      throw new acp.RequestError(
        -32000,
        `fs/read_text_file failed for ${params.path}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async writeTextFile(params: acp.WriteTextFileRequest): Promise<acp.WriteTextFileResponse> {
    const sid = params.sessionId || "";
    this.emitActivity(sid, "fs_write", {
      path: params.path,
      bytes: Buffer.byteLength(params.content || ""),
    });
    const resolved = this.checkFsPath(params.path, sid, "write_text_file", "write");
    try {
      await fsp.mkdir(path.dirname(resolved), { recursive: true });
      await fsp.writeFile(resolved, params.content, "utf8");
      return {};
    } catch (err) {
      throw new acp.RequestError(
        -32000,
        `fs/write_text_file failed for ${params.path}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  createTerminal(params: acp.CreateTerminalRequest): Promise<acp.CreateTerminalResponse> {
    const command = String(params.command || "").trim();
    if (!command) throw acp.RequestError.invalidParams(undefined, "terminal/create requires command");
    const sid = String(params.sessionId || "");
    const sessionCwd = this.getSessionCwd(sid);
    const cwd = params.cwd ? path.resolve(params.cwd) : sessionCwd || process.cwd();
    const roots = this.sessionRoots.get(sid) ?? [];
    if (!isPathAllowed(cwd, roots)) {
      const allowed = this.allowedRootsFor(sid);
      throw new acp.RequestError(
        -32602,
        `terminal/create denied: cwd ${cwd} is outside allowed workspace roots (${allowed.join(", ") || "none"})`,
      );
    }
    if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
      throw new acp.RequestError(
        -32602,
        `terminal/create: cwd does not exist or is not a directory: ${cwd}`,
      );
    }
    this.emitActivity(sid, "terminal_create", { command, args: params.args, cwd });
    const args = params.args ?? [];
    const envVars = params.env ? [...params.env] : [];
    const envMap: Record<string, string | undefined> = { ...process.env };
    for (const entry of envVars) {
      envMap[entry.name] = entry.value;
    }
    const adaptiveJobs = resolveAdaptiveCargoBuildJobs(envMap);
    if (adaptiveJobs) {
      envVars.push({ name: "CARGO_BUILD_JOBS", value: adaptiveJobs });
    }
    const scoped = wrapCommandForLinuxScope(command, args, {
      label: `AutumnFlow ACP Terminal (${this.agentId})`,
    });
    const created = this.terminals.create({
      command: scoped.command,
      args: scoped.args,
      cwd,
      workspaceRoot: sessionCwd || cwd,
      env: envVars.length > 0 ? envVars : undefined,
      outputByteLimit:
        typeof params.outputByteLimit === "number" ? params.outputByteLimit : undefined,
      sessionId: sid,
    });
    this.terminalOwners.set(created.terminalId, sid);
    const startedAt = Date.now();
    this.emitTerminalEvent?.({
      type: "started",
      sessionId: sid,
      terminalId: created.terminalId,
      command,
      args,
      cwd,
      startedAt,
    });
    void this.terminals.waitForExit(created.terminalId).then(
      (exit) => {
        if (this.exitedTerminals.has(created.terminalId)) return;
        this.exitedTerminals.add(created.terminalId);
        if (this.exitedTerminals.size > 500) {
          const oldest = this.exitedTerminals.values().next().value;
          if (oldest) this.exitedTerminals.delete(oldest);
        }
        let output = "";
        try {
          output = this.terminalDisplayOutput({
            sessionId: sid,
            terminalId: created.terminalId,
          }).output;
        } catch {
          const released = this.releasedTerminals.get(created.terminalId);
          if (released) output = released.output.output;
        }
        const killedByUser = this.killedByUserTerminals.delete(created.terminalId);
        this.emitTerminalEvent?.({
          type: "exited",
          sessionId: sid,
          terminalId: created.terminalId,
          exitCode: exit.exitCode ?? null,
          signal: exit.signal ?? null,
          output,
          killedByUser,
          completedAt: Date.now(),
        });
      },
      () => {
        this.killedByUserTerminals.delete(created.terminalId);
      },
    );
    return Promise.resolve(created);
  }

  /** Terminate a still-owned session terminal from the host UI. */
  killTerminalByUser(sessionId: string, terminalId: string): boolean {
    if (this.terminalOwners.get(terminalId) !== sessionId) return false;
    this.killedByUserTerminals.add(terminalId);
    try {
      this.terminals.kill(terminalId);
      return true;
    } catch {
      this.killedByUserTerminals.delete(terminalId);
      return false;
    }
  }

  private requireTerminalOwner(sessionId: string, terminalId: string): void {
    if (this.terminalOwners.get(terminalId) !== sessionId) {
      throw acp.RequestError.invalidParams(undefined, "Unknown terminal in this session");
    }
  }

  terminalOutput(params: acp.TerminalOutputRequest): Promise<acp.TerminalOutputResponse> {
    this.requireTerminalOwner(params.sessionId, params.terminalId);
    return Promise.resolve(this.terminals.getOutput(params.terminalId));
  }

  terminalDisplayOutput(params: acp.TerminalOutputRequest): AcpTerminalOutputSnapshot {
    const released = this.releasedTerminals.get(params.terminalId);
    if (released && released.sessionId === params.sessionId) {
      return released.output;
    }
    this.requireTerminalOwner(params.sessionId, params.terminalId);
    return this.terminals.getOutput(params.terminalId);
  }

  terminalWaitForExit(params: acp.WaitForTerminalExitRequest): Promise<acp.WaitForTerminalExitResponse> {
    this.requireTerminalOwner(params.sessionId, params.terminalId);
    return this.terminals.waitForExit(params.terminalId);
  }

  terminalKill(params: acp.KillTerminalRequest): Promise<acp.KillTerminalResponse> {
    this.requireTerminalOwner(params.sessionId, params.terminalId);
    return Promise.resolve(this.terminals.kill(params.terminalId));
  }

  terminalRelease(params: acp.ReleaseTerminalRequest): Promise<acp.ReleaseTerminalResponse> {
    this.requireTerminalOwner(params.sessionId, params.terminalId);
    try {
      const snapshot = this.terminals.getOutput(params.terminalId);
      this.releasedTerminals.set(params.terminalId, {
        sessionId: params.sessionId,
        output: snapshot,
      });
      // Bound released cache to 200 entries.
      if (this.releasedTerminals.size > 200) {
        const oldestKey = this.releasedTerminals.keys().next().value;
        if (oldestKey) this.releasedTerminals.delete(oldestKey);
      }
    } catch {
      // Ignore snapshot errors on already-disposed terminal.
    }
    this.terminalOwners.delete(params.terminalId);
    return Promise.resolve(this.terminals.release(params.terminalId));
  }
}

const SESSION_CWD_METHODS = new Set([
  "session/new",
  "session/load",
  "session/resume",
  "session/fork",
]);

/**
 * Decorate ANY `AgentTransportPort` (stdio ACP or native protocol transport) so:
 * 1. `session/new|load|resume|fork` honors the per-call `sessionCwdStorage` override
 *    (or previously recorded `hostGuard.getSessionCwd(sessionId)` during MCP recovery).
 * 2. `initialize` advertises `clientCapabilities.auth.terminal = true` when PTY
 *    terminal authentication is available on this host.
 */
export function decorateTransportWithSessionCwd(
  base: AgentTransportPort,
  hostGuard: StudioHostGuard,
  options?: { advertiseTerminalAuth?: () => boolean },
): AgentTransportPort {
  return {
    ...base,
    connect(input) {
      const conn = base.connect(input);
      const { endpoint } = conn;
      return {
        ...conn,
        endpoint: {
          ...endpoint,
          request<T>(method: string, params?: unknown, reqOpts?: { timeoutMs?: number; cancellationSignal?: AbortSignal }) {
            let nextParams = params;
            if (method === "initialize" && options?.advertiseTerminalAuth?.() && params && typeof params === "object") {
              const rec = params as Record<string, unknown>;
              const caps =
                rec.clientCapabilities && typeof rec.clientCapabilities === "object"
                  ? (rec.clientCapabilities as Record<string, unknown>)
                  : {};
              nextParams = {
                ...rec,
                clientCapabilities: {
                  ...caps,
                  auth: { terminal: true },
                },
              };
            } else if (SESSION_CWD_METHODS.has(method) && params && typeof params === "object") {
              const rec = params as Record<string, unknown>;
              const explicitCwd = sessionCwdStorage.getStore();
              const sessionId = typeof rec.sessionId === "string" ? rec.sessionId : "";
              const rememberedCwd = sessionId ? hostGuard.getSessionCwd(sessionId) : undefined;
              const targetCwd = explicitCwd || rememberedCwd;
              if (targetCwd) {
                nextParams = { ...rec, cwd: targetCwd };
              }
            }
            return endpoint.request<T>(method, nextParams, reqOpts);
          },
        },
        releaseSession(sessionId: string) {
          hostGuard.forgetSession(sessionId);
          conn.releaseSession?.(sessionId);
        },
      };
    },
  };
}

/**
 * Stdio ACP transport for `AcpClientEngine` using `@agentclientprotocol/sdk` +
 * `registerAcpClientHandlers` (preserving 100% of `dialect` extension requests,
 * notifications, permission reply encoding, and elicitation handling), while
 * routing `fs/*` and `terminal/*` through AutumnFlow's session-scoped `StudioHostGuard`.
 */
export function createStudioAcpEngineTransport(
  hostGuard: StudioHostGuard,
  options?: { advertiseTerminalAuth?: () => boolean },
): AgentTransportPort {
  const base: AgentTransportPort = {
    connect({ process: proc, handlers, runtimeId, clientInfo }) {
      const child = proc.rawHandle as ChildProcessWithoutNullStreams;
      const { connection, streamHandle } = connectSdkClient(
        child,
        (app) => {
          // Register session-scoped fs/* and terminal/* BEFORE SDK defaults
          // (ACP dispatches the first registered handler for each method).
          app
            .onRequest(acp.methods.client.fs.readTextFile, (ctx) => {
              handlers.onActivity?.(ctx.params.sessionId);
              return hostGuard.readTextFile(ctx.params, handlers.maxReadBytes);
            })
            .onRequest(acp.methods.client.fs.writeTextFile, (ctx) => {
              handlers.onActivity?.(ctx.params.sessionId);
              return hostGuard.writeTextFile(ctx.params);
            })
            .onRequest(acp.methods.client.terminal.create, (ctx) => {
              handlers.onActivity?.(ctx.params.sessionId);
              return hostGuard.createTerminal(ctx.params);
            })
            .onRequest(acp.methods.client.terminal.output, (ctx) => {
              handlers.onActivity?.(ctx.params.sessionId);
              return hostGuard.terminalOutput(ctx.params);
            })
            .onRequest(acp.methods.client.terminal.release, (ctx) => {
              handlers.onActivity?.(ctx.params.sessionId);
              return hostGuard.terminalRelease(ctx.params);
            })
            .onRequest(acp.methods.client.terminal.waitForExit, (ctx) => {
              handlers.onActivity?.(ctx.params.sessionId);
              return hostGuard.terminalWaitForExit(ctx.params);
            })
            .onRequest(acp.methods.client.terminal.kill, (ctx) => {
              handlers.onActivity?.(ctx.params.sessionId);
              return hostGuard.terminalKill(ctx.params);
            });

          const unscoped = () => {
            throw new Error("Session-scoped host operation required");
          };
          registerAcpClientHandlers(app, {
            ...handlers,
            fs: { readTextFile: unscoped, writeTextFile: unscoped },
            terminals: {
              create: unscoped,
              getOutput: unscoped,
              waitForExit: unscoped,
              kill: unscoped,
              release: unscoped,
              releaseAll: () => hostGuard.releaseAll(),
            },
          });
        },
        runtimeId,
        clientInfo,
        {
          maxLineBytes: handlers.maxLineBytes,
          onOtherLine: handlers.onDiagnosticLine,
          onOversizedLine: handlers.onOversizedLine,
        },
      );

      return {
        endpoint: {
          request: <T>(
            method: string,
            params?: unknown,
            reqOpts?: { timeoutMs?: number; cancellationSignal?: AbortSignal },
          ) =>
            reqOpts?.cancellationSignal
              ? connection.agent.request<T, unknown>(method, params, {
                  cancellationSignal: reqOpts.cancellationSignal,
                })
              : sdkRequest<T, unknown>(connection.agent, method, params, reqOpts?.timeoutMs),
          requestWithActivity: (method, params, reqOpts) =>
            sdkRequestWithActivity(connection.agent, method, params, reqOpts),
          notify: (method, params) => connection.agent.notify(method, params),
          closeSessions: (ids, timeout) => closeAcpSessions(connection.agent, ids, timeout),
          createActivityController: createSdkRequestActivityController,
        },
        releaseSession(sessionId: string) {
          hostGuard.forgetSession(sessionId);
        },
        close: () => {
          hostGuard.releaseAll();
          connection.close();
          streamHandle.dispose();
        },
      };
    },
  };

  return decorateTransportWithSessionCwd(base, hostGuard, options);
}
